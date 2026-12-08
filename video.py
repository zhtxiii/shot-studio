import os
from urllib.parse import quote

import httpx

API_BASE = os.environ.get("SHOT_VIDEO_API", "https://api.minimax.cn").rstrip("/")
MODELS = {
    "MiniMax-H3": {"resolutions": ["480P", "768P", "2K"], "min_duration": 4},
    "MiniMax-H3-Highspeed": {"resolutions": ["480P", "768P"], "min_duration": 4},
    "MiniMax-H3-Lite": {"resolutions": ["480P", "768P"], "min_duration": 4},
    "MiniMax-H3-Max": {"resolutions": ["480P", "768P"], "min_duration": 5},
}
RATIOS = {"16:9": (16, 9), "9:16": (9, 16), "1:1": (1, 1)}
TITLES = {"text": "文生视频", "first": "首帧", "last": "尾帧", "both": "首尾帧", "reference": "参考图"}


def build_payload(shot: dict, settings: dict, images: list[str]) -> dict:
    mode = shot["mode"]
    roles = {
        "text": [],
        "first": ["first_frame"],
        "last": ["last_frame"],
        "both": ["first_frame", "last_frame"],
        "reference": ["reference_image"] * len(images),
    }[mode]
    content = [{"type": "text", "text": shot["prompt"]}]
    for role, source in zip(roles, images, strict=True):
        content.append({"type": "image_url", "role": role, "image_url": {"url": source}})
    return {
        "model": settings["model"],
        "resolution": settings["resolution"],
        "ratio": "adaptive" if mode in {"first", "last", "both"} else settings["ratio"],
        "duration": shot["duration"],
        "content": content,
    }


class VideoError(Exception):
    pass


def message(response: httpx.Response) -> str:
    status = response.status_code
    hints = {
        401: "MiniMax 未授权，请检查视频 API Key。",
        402: "MiniMax 账户余额不足。",
        422: "MiniMax 拒绝了此次请求，请检查提示词或素材。",
        429: "MiniMax 当前限流，请稍后重新生成。",
    }
    return hints.get(status, f"MiniMax 请求失败（HTTP {status}）。")


async def submit(client: httpx.AsyncClient, key: str, payload: dict) -> str:
    try:
        res = await client.post(
            f"{API_BASE}/v2/video_generation", json=payload, headers={"Authorization": f"Bearer {key}"}
        )
    except httpx.HTTPError as exc:
        raise VideoError("提交时连接中断，任务可能已到达 MiniMax。请先在服务商后台核实，再重试。") from exc
    if not res.is_success:
        raise VideoError(message(res))
    try:
        task_id = res.json()["task_id"]
        if not isinstance(task_id, (str, int)) or not str(task_id):
            raise ValueError
    except (KeyError, TypeError, ValueError) as exc:
        raise VideoError("MiniMax 未返回任务编号。请先在服务商后台核实，再重试。") from exc
    return str(task_id)


async def query(client: httpx.AsyncClient, key: str, task_id: str) -> dict:
    res = await client.get(
        f"{API_BASE}/v2/query/video_generation/{quote(task_id, safe='')}",
        headers={"Authorization": f"Bearer {key}"},
    )
    if res.status_code == 429 or res.status_code >= 500:
        res.raise_for_status()
    if not res.is_success:
        raise VideoError(message(res))
    try:
        task = res.json()["task"]
        if isinstance(task, dict) and "status" in task:
            return task
    except (KeyError, TypeError, ValueError):
        pass
    raise VideoError("MiniMax 返回了无法读取的任务状态。")
