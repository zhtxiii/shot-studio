import os
import re
import tomllib
from dataclasses import dataclass
from pathlib import Path
from urllib.parse import urlsplit

import httpx

RATIOS = {"16:9": (16, 9), "9:16": (9, 16), "1:1": (1, 1)}
TITLES = {"text": "文生视频", "first": "首帧", "last": "尾帧", "both": "首尾帧", "reference": "参考图"}
SEEDANCE_RATIOS = (*RATIOS, "4:3", "3:4", "21:9")
LOOPBACK = {"127.0.0.1", "localhost", "::1"}
ROOT = Path(__file__).resolve().parent


@dataclass(frozen=True)
class Provider:
    label: str
    protocol: str
    base_url: str
    base_urls: tuple[str, ...]
    key_file: Path | None
    key_env: str
    key_header: str
    key_storage: str
    task_prefix: str
    submit_path: str
    status_path: str
    result_path: str
    result_hosts: tuple[str, ...]

    def load_key(self) -> str:
        if self.key_file and self.key_file.is_file():
            return self.key_file.read_text(encoding="utf-8-sig").strip()
        return os.environ.get(self.key_env, "").strip()

    def approve_result_url(self, source: str) -> bool:
        if not isinstance(source, str):
            return False
        try:
            address = urlsplit(source)
            host = address.hostname or ""
            if address.username is not None or address.password is not None:
                return False
            if address.scheme == "https" and address.port in {None, 443}:
                if self.protocol == "ark":
                    return host in self.result_hosts
                return any(host == domain or host.endswith(f".{domain}") for domain in self.result_hosts)
            return (
                address.scheme == "http" and host in LOOPBACK
                and address.netloc == urlsplit(self.base_url).netloc
            )
        except ValueError:
            return False


def configured_origin(value: str, provider_id: str) -> str:
    base = value.strip().rstrip("/")
    address = urlsplit(base)
    valid_protocol = address.scheme == "https" or (address.scheme == "http" and address.hostname in LOOPBACK)
    if (not valid_protocol or not address.hostname or address.username is not None
            or address.path or address.query or address.fragment or any(char.isspace() for char in base)):
        raise ValueError(f"{provider_id}: configure an HTTPS origin or a local HTTP origin.")
    port = address.port
    host = address.hostname if ":" not in address.hostname else f"[{address.hostname}]"
    port_suffix = f":{port}" if port is not None and port != {"https": 443, "http": 80}[address.scheme] else ""
    return f"{address.scheme}://{host}{port_suffix}"


def load_config() -> tuple[dict[str, Provider], dict[str, dict], dict]:
    config_path = Path(os.environ.get("SHOT_STUDIO_CONFIG", ROOT / "providers.toml")).expanduser()
    if "SHOT_STUDIO_CONFIG" not in os.environ and not config_path.exists():
        config_path = ROOT / "providers.example.toml"
    with config_path.open("rb") as file:
        config = tomllib.load(file)

    providers = {}
    models = {}
    prefixes = set()
    for provider_id, spec in config["providers"].items():
        base = (os.environ.get(spec.get("base_url_env", "")) or spec["base_url"]).strip().rstrip("/")
        if not base:
            continue
        base = configured_origin(base, provider_id)
        protocol = spec.get("protocol", "minimax")
        if protocol not in {"minimax", "ark"}:
            raise ValueError(f"{provider_id}: unsupported video API protocol.")
        ark = protocol == "ark"
        origins = {base: None}
        for url in spec.get("base_urls", []):
            origins[configured_origin(url, provider_id)] = None
        prefix = spec.get("task_prefix", provider_id)
        if not re.fullmatch(r"[A-Za-z0-9_-]{0,40}", prefix) or prefix in prefixes:
            raise ValueError(f"{provider_id}: invalid or duplicate task_prefix.")
        prefixes.add(prefix)
        submit_path = spec["submit_path"]
        status_path = spec["status_path"]
        result_path = spec.get("result_path", "")
        result_hosts = tuple(spec.get("result_hosts", ()))
        if bool(result_path) == bool(result_hosts):
            raise ValueError(f"{provider_id}: configure either result_path or result_hosts.")
        paths = [(submit_path, False), (status_path, True)]
        if result_path:
            paths.append((result_path, True))
        for path, uses_task in paths:
            if not path.startswith("/") or path.startswith("//") or path.count("{task_id}") != int(uses_task):
                raise ValueError(f"{provider_id}: invalid API path template.")
        key_file = spec.get("key_file", "")
        key_override = os.environ.get(spec.get("key_file_env", ""))
        key_path = config_path.parent / Path(key_file).expanduser() if key_file else None
        if key_override:
            key_path = Path(key_override).expanduser()
        providers[provider_id] = Provider(
            label=spec["label"], protocol=protocol, base_url=base, base_urls=tuple(origins),
            key_file=key_path,
            key_env=spec.get("key_env", ""), key_header=spec["key_header"], key_storage=spec["key_storage"],
            task_prefix=prefix, submit_path=submit_path, status_path=status_path,
            result_path=result_path, result_hosts=result_hosts,
        )
        for name, model in spec["models"].items():
            if name in models:
                raise ValueError(f"{provider_id}: duplicate model ID {name}.")
            models[name] = {
                "modes": [mode for mode in TITLES if not ark or mode != "last"],
                "ratios": SEEDANCE_RATIOS if ark else tuple(RATIOS),
                "adaptive_modes": [] if ark else ["first", "last", "both"],
                "max_duration": 15, "max_references": 9,
                "default_resolution": "720p" if ark else model["resolutions"][-1],
                **model, "provider": provider_id,
                "seedance": ark,
            }

    if not models:
        raise ValueError("Configure at least one video provider and model.")
    defaults = config["defaults"].copy()
    if defaults["model"] not in models:
        defaults["model"] = next(iter(models))
    default_model = models[defaults["model"]]
    resolutions = default_model["resolutions"]
    if defaults["resolution"] not in resolutions:
        defaults["resolution"] = default_model["default_resolution"]
    if defaults["ratio"] not in default_model["ratios"]:
        defaults["ratio"] = default_model["ratios"][0]
    return providers, models, defaults


PROVIDERS, MODELS, DEFAULTS = load_config()
PROVIDERS_BY_PREFIX = {provider.task_prefix: provider for provider in PROVIDERS.values()}


def build_payload(shot: dict, model: dict, images: list[str]) -> dict:
    mode = shot["mode"]
    roles = {
        "text": [],
        "first": ["first_frame"],
        "last": ["last_frame"],
        "both": ["first_frame", "last_frame"],
        "reference": ["reference_image"] * len(images),
    }[mode]
    prompt = shot["prompt"].strip()
    content = [{"type": "text", "text": prompt}] if prompt else []
    for role, source in zip(roles, images, strict=True):
        content.append({"type": "image_url", "role": role, "image_url": {"url": source}})
    payload = {
        **model.get("request_options", {}),
        **model.get("mode_options", {}).get(mode, {}),
        "model": model.get("request_model", shot["model"]),
        "resolution": shot["resolution"],
        "ratio": "adaptive" if mode in model["adaptive_modes"] else shot["ratio"],
        "duration": shot["duration"],
        "content": content,
    }
    if model["seedance"]:
        payload["generate_audio"] = shot["generate_audio"]
    return payload


class VideoError(Exception):
    pass


def message(response: httpx.Response, provider: Provider) -> str:
    status = response.status_code
    label = provider.label
    if provider.protocol == "ark":
        try:
            code = response.json()["error"]["code"]
        except (KeyError, TypeError, ValueError):
            code = None
        if code == "AccountOverdue" or status == 402:
            return "火山方舟账户余额不足或已欠费，请在方舟控制台检查。"
        if code in ("ModelNotOpen", "InvalidEndpointOrModel.NotFound"):
            return "火山方舟找不到此模型或账号尚未开通它，请在方舟控制台检查模型权限。"
        if status == 403:
            return "火山方舟拒绝访问，请检查 API Key 权限和模型开通状态。"
    hints = {
        400: f"{label} 拒绝了此次请求，请检查提示词或素材。",
        401: f"{label} 未授权，请检查对应的 API Key。",
        402: f"{label} 账户余额不足。",
        404: f"{label} 任务不存在或结果已清理。",
        422: f"{label} 拒绝了此次请求，请检查提示词或素材。",
        429: f"{label} 当前繁忙，请稍后重试。",
    }
    return hints.get(status, f"{label} 请求失败（HTTP {status}）。")


async def submit(client: httpx.AsyncClient, key: str, payload: dict, provider: Provider) -> str:
    try:
        res = await client.post(
            provider.base_url + provider.submit_path, json=payload, headers={"Authorization": f"Bearer {key}"}
        )
    except httpx.HTTPError as exc:
        raise VideoError(f"提交时连接中断，任务可能已到达 {provider.label}。请先核实，再重试。") from exc
    if not res.is_success:
        raise VideoError(message(res, provider))
    try:
        task_id = res.json()["id" if provider.protocol == "ark" else "task_id"]
        if not isinstance(task_id, (str, int)) or not str(task_id):
            raise ValueError
    except (KeyError, TypeError, ValueError) as exc:
        raise VideoError(f"{provider.label} 未返回任务编号。请先核实，再重试。") from exc
    return str(task_id)


async def query(client: httpx.AsyncClient, key: str, task_id: str, provider: Provider) -> dict:
    res = await client.get(
        provider.base_url + provider.status_path.replace("{task_id}", task_id),
        headers={"Authorization": f"Bearer {key}"},
    )
    if res.status_code == 429 or res.status_code >= 500:
        res.raise_for_status()
    if not res.is_success:
        raise VideoError(message(res, provider))
    try:
        data = res.json()
        if provider.protocol == "ark" and isinstance(data["status"], str):
            task = {"status": data["status"]}
            content = data.get("content")
            if isinstance(content, dict) and isinstance(content.get("video_url"), str):
                task["content"] = {"url": content["video_url"]}
            if type(data.get("duration")) is int and data["duration"] > 0:
                task["duration"] = data["duration"]
            return task
        task = data["task"]
        if isinstance(task, dict) and isinstance(task.get("status"), str):
            return task
    except (AttributeError, KeyError, TypeError, ValueError):
        pass
    raise VideoError(f"{provider.label} 返回了无法读取的任务状态。")
