import hmac
import json
import os
import re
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
DEFAULT = {"model": "MiniMax-H3", "resolution": "768P", "ratio": "16:9"}
MAX_BODY = 36 * 1024 * 1024
MAX_VIDEO = 450 * 1024 * 1024
IMAGE_PREFIX = "data:image/webp;base64,"
BASE64 = re.compile(r"[A-Za-z0-9+/]+={0,2}")
UPSTREAM_ID = re.compile(r"[A-Za-z0-9_-]{1,80}")
TaskID = Annotated[str, PathParam(pattern=r"^[A-Za-z0-9_-]{1,80}\.[0-9a-f]{64}$")]


def load_key() -> str:
    configured = os.environ.get("SHOT_VIDEO_KEY_FILE")
    if configured and Path(configured).is_file():
        return Path(configured).read_text(encoding="utf-8-sig").strip()
    return os.environ.get("MINIMAX_API_KEY", "").strip()


def provider_key(request: Request) -> str:
    key = request.headers.get("x-minimax-key") or load_key()
    if not key:
        raise HTTPException(400, "请先设置 MiniMax API Key。")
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
    prompt: str = Field(min_length=1, max_length=7000)
    duration: int = Field(ge=4, le=15)
    model: str
    resolution: str
    ratio: str
    images: list[str] = Field(default_factory=list, max_length=9)


@app.get("/")
def index():
    return FileResponse(ROOT / "static/index.html", headers={"Cache-Control": "no-cache"})


@app.get("/api/config")
def config():
    return {
        "defaults": DEFAULT, "has_key": bool(load_key()), "models": video.MODELS,
        "modes": video.TITLES, "ratios": list(video.RATIOS),
    }


@app.post("/api/generate", status_code=202)
async def generate(request: Request):
    key = provider_key(request)
    body = bytearray()
    async for chunk in request.stream():
        if len(body) + len(chunk) > MAX_BODY:
            raise HTTPException(413, "发送给 MiniMax 的参考图片总大小超过限制。")
        body.extend(chunk)
    try:
        form = Generation.model_validate(json.loads(body))
    except (ValidationError, ValueError, UnicodeError):
        raise HTTPException(400, "请检查镜头提示词、时长和素材。") from None
    del body
    model = video.MODELS.get(form.model)
    if not model or form.resolution not in model["resolutions"] or form.ratio not in video.RATIOS:
        raise HTTPException(400, "视频模型、分辨率或画面比例不受支持。")
    if form.duration < model["min_duration"]:
        raise HTTPException(400, f"当前模型单镜最短 {model['min_duration']} 秒。")
    if not form.prompt.strip():
        raise HTTPException(400, "请填写镜头提示词。")
    expected = {"text": 0, "first": 1, "last": 1, "both": 2}
    valid_image_count = bool(form.images) if form.mode == "reference" else len(form.images) == expected[form.mode]
    if not valid_image_count:
        raise HTTPException(400, "请选齐该生成方式所需的图片。")
    for image in form.images:
        prefix, match, data = image.partition(",")
        if (
            prefix + match != IMAGE_PREFIX or len(data) > 4 * 1024 * 1024
            or len(data) % 4 or not BASE64.fullmatch(data)
        ):
            raise HTTPException(400, "参考图片格式无效或体积过大。")
    values = form.model_dump(exclude={"images"})
    payload = video.build_payload(values, values, form.images)
    async with httpx.AsyncClient(timeout=httpx.Timeout(60, connect=15.0)) as client:
        try:
            upstream_id = await video.submit(client, key, payload)
            if not UPSTREAM_ID.fullmatch(upstream_id):
                raise video.VideoError("MiniMax 返回了无法读取的任务编号，请在服务商后台核实。")
            return {"task_id": f"{upstream_id}.{task_signature(key, upstream_id)}"}
        except video.VideoError as exc:
            raise HTTPException(502, str(exc)) from None


def task_signature(key: str, task_id: str) -> str:
    return hmac.new(key.encode(), f"shot-studio:task:{task_id}".encode(), "sha256").hexdigest()


async def task_status(client: httpx.AsyncClient, request: Request, handle: str) -> dict:
    task_id, _, signature = handle.partition(".")
    key = provider_key(request)
    if not hmac.compare_digest(task_signature(key, task_id), signature):
        raise HTTPException(403, "此任务无法用当前的 MiniMax 密钥查询。")
    try:
        return await video.query(client, key, task_id)
    except video.VideoError as exc:
        raise HTTPException(422, str(exc)) from None
    except httpx.HTTPError:
        raise HTTPException(503, "连接 MiniMax 失败，浏览器会稍后再查。") from None


@app.get("/api/tasks/{task_id}")
async def task_state(task_id: TaskID, request: Request):
    async with httpx.AsyncClient(timeout=25) as client:
        task = await task_status(client, request, task_id)
    status = task["status"]
    if status in {"failed", "cancelled", "expired"}:
        return {"state": "failed"}
    return {"state": "ready" if status == "succeeded" and (task.get("content") or {}).get("url") else "running"}


def approved_source(source: str) -> bool:
    try:
        address = urlsplit(source)
        host = address.hostname or ""
        if address.username or address.password:
            return False
        if address.scheme == "https" and address.port in {None, 443}:
            return any(
                host == domain or host.endswith(f".{domain}")
                for domain in ("aliyuncs.com", "hailuoai.com", "minimax.io", "minimax.cn", "minimaxi.com")
            )
        return (
            address.scheme == "http" and host in {"localhost", "127.0.0.1"}
            and address.netloc == urlsplit(video.API_BASE).netloc
        )
    except ValueError:
        return False


@app.get("/api/tasks/{task_id}/video")
async def task_video(task_id: TaskID, request: Request):
    async with httpx.AsyncClient(timeout=25) as client:
        task = await task_status(client, request, task_id)
    source = (task.get("content") or {}).get("url") if task["status"] == "succeeded" else None
    if not isinstance(source, str) or not approved_source(source):
        raise HTTPException(422, "MiniMax 暂无有效的视频下载地址。")
    client = httpx.AsyncClient(timeout=httpx.Timeout(60, connect=15.0))
    try:
        upstream = await client.send(client.build_request("GET", source, headers={"Accept-Encoding": "identity"}), stream=True)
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
