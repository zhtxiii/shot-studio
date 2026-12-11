import hmac
import json
import re
from dataclasses import replace
from pathlib import Path
from typing import Annotated, Literal
from urllib.parse import urlsplit

import httpx
from fastapi import FastAPI, HTTPException, Request
from fastapi import Path as PathParam
from fastapi.responses import FileResponse, JSONResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field, ValidationError
from starlette.background import BackgroundTask

import video

ROOT = Path(__file__).resolve().parent
MAX_BODY = 36 * 1024 * 1024
MAX_VIDEO = 450 * 1024 * 1024
IMAGE_PREFIXES = {"data:image/webp;base64", "data:image/png;base64", "data:image/jpeg;base64"}
BASE64 = re.compile(r"[A-Za-z0-9+/]+={0,2}")
UPSTREAM_ID = re.compile(r"[A-Za-z0-9_-]{1,80}")
TaskID = Annotated[str, PathParam(pattern=r"^(?:[A-Za-z0-9_-]{1,40}\.)?[A-Za-z0-9_-]{1,80}\.[0-9a-f]{64}$")]


def request_provider(request: Request, provider: video.Provider) -> tuple[video.Provider, str]:
    base = request.headers.get("X-Video-API-Base", "")
    if not base or base == provider.base_url:
        return provider, base
    if base not in provider.base_urls:
        raise HTTPException(400, "所选模型未配置此视频 API 地址。")
    return replace(provider, base_url=base, key_file=None, key_env=""), base


def provider_key(request: Request, provider: video.Provider) -> str:
    key = request.headers.get(provider.key_header) or provider.load_key()
    if not key:
        raise HTTPException(400, f"请先设置 {provider.label} API Key。")
    if not 12 <= len(key) <= 2048 or not key.isascii() or any(char.isspace() for char in key):
        raise HTTPException(400, "API Key 格式无效。")
    return key


app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None)


@app.middleware("http")
async def access(request: Request, call_next):
    host = request.headers.get("host", "")
    server = request.scope.get("server")
    allowed_hosts = {server[0]} if server else set()
    if allowed_hosts & {"127.0.0.1", "::1"}:
        allowed_hosts.add("localhost")
    try:
        address = urlsplit(f"//{host}")
        valid_host = address.hostname in allowed_hosts and not (address.username or address.path)
    except ValueError:
        valid_host = False
    if not valid_host:
        return JSONResponse({"detail": "请使用分镜工坊的局域网 IP 地址。"}, 403)
    if request.url.path.startswith("/api/"):
        origin = request.headers.get("origin")
        if request.headers.get("sec-fetch-site") == "cross-site" or (
            origin and urlsplit(origin).netloc != host
        ):
            return JSONResponse({"detail": "请求来源无效。"}, 403)
    response = await call_next(request)
    if request.url.path.startswith("/api/"):
        response.headers["Cache-Control"] = "no-store"
    response.headers["X-Content-Type-Options"] = "nosniff"
    return response


class Generation(BaseModel):
    mode: Literal["text", "first", "last", "both", "reference"]
    prompt: str = Field(default="", max_length=7000)
    duration: int = Field(ge=4, le=30)
    model: str
    resolution: str
    ratio: str
    images: list[str] = Field(default_factory=list, max_length=30)
    generate_audio: bool = True


@app.get("/")
def index():
    return FileResponse(ROOT / "static/index.html", headers={"Cache-Control": "no-cache"})


@app.get("/api/config")
def config():
    return {
        "defaults": video.DEFAULTS,
        "providers": {name: {
            "name": provider.label, "header": provider.key_header, "storage": provider.key_storage,
            "task_prefix": provider.task_prefix, "has_key": bool(provider.load_key()),
            "base_url": provider.base_url, "base_urls": provider.base_urls,
            "submit_path": provider.submit_path,
        } for name, provider in video.PROVIDERS.items()},
        "models": {name: {
            field: model[field] for field in (
                "label", "hint", "provider", "resolutions", "min_duration", "request_model",
                "max_duration", "modes", "ratios", "adaptive_modes", "max_references",
                "default_resolution", "seedance", "hevc_resolutions",
            ) if field in model
        } for name, model in video.MODELS.items()},
        "modes": video.TITLES, "ratios": list(video.RATIOS),
    }


@app.post("/api/generate", status_code=202)
async def generate(request: Request):
    body = bytearray()
    async for chunk in request.stream():
        if len(body) + len(chunk) > MAX_BODY:
            raise HTTPException(413, "参考图片总大小超过限制。")
        body.extend(chunk)
    try:
        form = Generation.model_validate(json.loads(body))
    except (ValidationError, ValueError, UnicodeError):
        raise HTTPException(400, "请检查镜头提示词、时长和素材。") from None
    del body
    model = video.MODELS.get(form.model)
    if not model or form.resolution not in model["resolutions"]:
        raise HTTPException(400, "视频模型、分辨率或画面比例不受支持。")
    if form.mode not in model["modes"]:
        raise HTTPException(400, "当前模型不支持该生成方式，请为这个镜头重新选择。")
    if form.ratio not in model["ratios"] and not (model["seedance"] and form.ratio == "adaptive"):
        raise HTTPException(400, "当前模型不支持该画面比例。")
    if not model["min_duration"] <= form.duration <= model["max_duration"]:
        raise HTTPException(400, f"当前模型单镜时长为 {model['min_duration']}–{model['max_duration']} 秒。")
    if not form.prompt.strip() and (form.mode == "text" or not model["seedance"]):
        raise HTTPException(400, "请填写镜头提示词。")
    expected = {"text": 0, "first": 1, "last": 1, "both": 2}
    if form.mode == "reference":
        if not 1 <= len(form.images) <= model["max_references"]:
            raise HTTPException(400, f"当前模型需要 1–{model['max_references']} 张参考图。")
        valid_image_count = True
    else:
        valid_image_count = len(form.images) == expected[form.mode]
    if not valid_image_count:
        raise HTTPException(400, "请选齐该生成方式所需的图片。")
    for image in form.images:
        prefix, match, data = image.partition(",")
        if (
            not match or prefix not in IMAGE_PREFIXES or len(data) > 4 * 1024 * 1024
            or len(data) % 4 or not BASE64.fullmatch(data)
        ):
            raise HTTPException(400, "参考图片格式无效或体积过大。")
    provider, base = request_provider(request, video.PROVIDERS[model["provider"]])
    key = provider_key(request, provider)
    payload = video.build_payload(form.model_dump(exclude={"images"}), model, form.images)
    async with httpx.AsyncClient(timeout=httpx.Timeout(60, connect=15.0)) as client:
        try:
            upstream_id = await video.submit(client, key, payload, provider)
            if not UPSTREAM_ID.fullmatch(upstream_id):
                raise video.VideoError("生成服务返回了无法读取的任务编号，请在服务商后台核实。")
            task = f"{provider.task_prefix}.{upstream_id}" if provider.task_prefix else upstream_id
            return {"task_id": f"{task}.{task_signature(key, task, base)}"}
        except video.VideoError as exc:
            raise HTTPException(502, str(exc)) from None


def task_signature(key: str, task_id: str, base: str) -> str:
    context = f":{base}" if base else ""
    return hmac.new(key.encode(), f"shot-studio:task:{task_id}{context}".encode(), "sha256").hexdigest()


def task_credentials(request: Request, handle: str) -> tuple[str, str, video.Provider]:
    signed_id, _, signature = handle.rpartition(".")
    prefix, _, upstream_id = signed_id.rpartition(".")
    provider = video.PROVIDERS_BY_PREFIX.get(prefix)
    if not provider:
        raise HTTPException(422, "该任务的视频生成服务尚未配置。")
    provider, base = request_provider(request, provider)
    key = provider_key(request, provider)
    if not hmac.compare_digest(task_signature(key, signed_id, base), signature):
        raise HTTPException(403, "此任务无法用当前的 API Key 查询。")
    return upstream_id, key, provider


async def task_status(task_id: str, key: str, provider: video.Provider) -> dict:
    async with httpx.AsyncClient(timeout=25) as client:
        try:
            return await video.query(client, key, task_id, provider)
        except video.VideoError as exc:
            raise HTTPException(422, str(exc)) from None
        except httpx.HTTPError:
            raise HTTPException(503, "连接视频生成服务失败，浏览器会稍后再查。") from None


@app.get("/api/tasks/{task_id}")
async def task_state(task_id: TaskID, request: Request):
    task = await task_status(*task_credentials(request, task_id))
    status = task["status"]
    if status in {"failed", "cancelled", "expired"}:
        return {"state": "failed"}
    if status == "succeeded" and (task.get("content") or {}).get("url"):
        result = {"state": "ready"}
        if type(task.get("steps")) is int:
            result["steps"] = task["steps"]
        if type(task.get("duration")) is int:
            result["duration"] = task["duration"]
        return result
    if status == "queued":
        return {"state": "running", "queued": True}
    result = {"state": "running"}
    phase, progress = task.get("phase"), task.get("progress")
    if phase in ("preparing", "conditioning", "sampling", "decoding", "encoding", "finalizing"):
        result["phase"] = phase
    if type(progress) is int and 0 <= progress <= 100:
        result["progress"] = progress
    return result


@app.get("/api/tasks/{task_id}/video")
async def task_video(task_id: TaskID, request: Request):
    upstream_id, key, provider = task_credentials(request, task_id)
    task = await task_status(upstream_id, key, provider)
    source = (task.get("content") or {}).get("url") if task["status"] == "succeeded" else None
    headers = {"Accept-Encoding": "identity"}
    invalid_source = f"{provider.label} 暂无有效的视频下载地址。"
    if provider.result_path:
        expected = provider.result_path.replace("{task_id}", upstream_id)
        if source != expected:
            raise HTTPException(422, invalid_source)
        source = provider.base_url + expected
        headers["Authorization"] = f"Bearer {key}"
    elif not provider.approve_result_url(source):
        raise HTTPException(422, invalid_source)
    client = httpx.AsyncClient(timeout=httpx.Timeout(60, connect=15.0))
    try:
        upstream = await client.send(client.build_request("GET", source, headers=headers), stream=True, follow_redirects=False)
        upstream.raise_for_status()
        size = int(upstream.headers.get("content-length", "0"))
        if size > MAX_VIDEO:
            raise HTTPException(413, "生成的视频文件太大。")
    except (httpx.HTTPError, ValueError):
        await client.aclose()
        raise HTTPException(503, "视频回传失败，请重试。") from None
    except BaseException:
        await client.aclose()
        raise

    async def transfer():
        total = 0
        try:
            async for chunk in upstream.aiter_bytes(256 * 1024):
                total += len(chunk)
                if total > MAX_VIDEO:
                    raise RuntimeError("Upstream video exceeded the transfer limit.")
                yield chunk
        except httpx.HTTPError:
            raise RuntimeError("Upstream video transfer failed.") from None
        finally:
            await client.aclose()

    headers = {"Content-Length": str(size)} if size and not upstream.headers.get("content-encoding") else {}
    return StreamingResponse(
        transfer(), media_type="video/mp4", headers=headers,
        background=BackgroundTask(client.aclose),
    )


app.mount("/static", StaticFiles(directory=ROOT / "static"), name="static")
for name, folder in {
    "ffmpeg": "@ffmpeg/ffmpeg/dist/esm",
    "ffmpeg-core": "@ffmpeg/core/dist/esm",
}.items():
    app.mount(f"/vendor/{name}", StaticFiles(directory=ROOT / "node_modules" / folder), name=name)
