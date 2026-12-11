import json
import os
import unittest
from pathlib import Path
from unittest.mock import patch

import httpx

import app
import video

STANDARD = "doubao-seedance-2-0-260128"
FLASH = "doubao-seedance-2-5-flash-261115"
ARK_KEY = "synthetic-ark-key"
MP4 = b"\x00\x00\x00\x18ftypmock"
IMAGE = "data:image/png;base64,AA=="
RESULT = "https://ark-acg-cn-beijing.tos-cn-beijing.volces.com/test.mp4?signed=1"
ORIGINAL_RESULT = "https://ark-content-generation-cn-beijing.tos-cn-beijing.volces.com/test.mp4?signed=1"
HTTPClient = httpx.AsyncClient


class SeedanceTest(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        example = Path(__file__).resolve().parents[1] / "providers.example.toml"
        with patch.dict(os.environ, {"SHOT_STUDIO_CONFIG": str(example), "ARK_API_KEY": "", "SHOT_ARK_KEY_FILE": ""}):
            providers, models, defaults = video.load_config()
        config = patch.multiple(
            video, PROVIDERS=providers, MODELS=models, DEFAULTS=defaults,
            PROVIDERS_BY_PREFIX={p.task_prefix: p for p in providers.values()},
        )
        config.start()
        self.addCleanup(config.stop)
        self.seen = []
        self.status = "queued"
        self.result = RESULT
        self.submit_error = None
        self.upstream = httpx.MockTransport(self.handle_upstream)
        mock = patch.object(app.httpx, "AsyncClient", side_effect=lambda **kwargs: HTTPClient(transport=self.upstream, **kwargs))
        mock.start()
        self.addCleanup(mock.stop)
        self.client = HTTPClient(transport=httpx.ASGITransport(app=app.app), base_url="http://127.0.0.1:1244")
        self.addAsyncCleanup(self.client.aclose)
        self.headers = {"X-Ark-Key": ARK_KEY, "X-Video-API-Base": providers["ark"].base_url}

    def handle_upstream(self, request):
        self.seen.append(request)
        if str(request.url) in (RESULT, ORIGINAL_RESULT):
            self.assertNotIn("Authorization", request.headers)
            return httpx.Response(200, content=MP4)
        self.assertEqual(request.url.host, "ark.cn-beijing.volces.com")
        self.assertEqual(request.headers["Authorization"], f"Bearer {ARK_KEY}")
        if request.method == "POST":
            self.assertEqual(request.url.path, "/api/v3/contents/generations/tasks")
            if self.submit_error:
                return httpx.Response(403, json={"error": {"code": self.submit_error, "message": "private vendor message"}})
            return httpx.Response(200, json={"id": "cgt-test-1"})
        self.assertEqual(request.url.path, "/api/v3/contents/generations/tasks/cgt-test-1")
        return httpx.Response(200, json={"status": self.status, "duration": 15, "content": {"video_url": self.result}})

    def generation(self, **changes):
        return {"model": STANDARD, "resolution": "720p", "ratio": "21:9", "duration": 15,
                "prompt": "一座山的倒影", "mode": "text", **changes}

    async def post(self, **changes):
        return await self.client.post("/api/generate", headers=self.headers, json=self.generation(**changes))

    async def test_task_lifecycle_and_download(self):
        response = await self.post(generate_audio=False)
        self.assertEqual(response.status_code, 202, response.text)
        path = "/api/tasks/" + response.json()["task_id"]
        self.assertTrue(path.startswith("/api/tasks/ark.cgt-test-1."))
        self.assertEqual(json.loads(self.seen[0].content), {
            "model": STANDARD, "resolution": "720p", "ratio": "21:9", "duration": 15,
            "generate_audio": False, "content": [{"type": "text", "text": "一座山的倒影"}],
        })
        response = await self.client.get(path, headers=self.headers)
        self.assertEqual(response.json(), {"state": "running", "queued": True})
        self.status = "succeeded"
        response = await self.client.get(path, headers=self.headers)
        self.assertEqual(response.json(), {"state": "ready", "duration": 15})
        for source in (RESULT, ORIGINAL_RESULT):
            with self.subTest(source=source):
                self.result = source
                response = await self.client.get(path + "/video", headers=self.headers)
                self.assertEqual(response.content, MP4)
                self.assertEqual(response.headers["Content-Type"], "video/mp4")
        self.result = "https://elsewhere.example/test.mp4"
        response = await self.client.get(path + "/video", headers=self.headers)
        self.assertEqual(response.status_code, 422)
        self.status = "expired"
        response = await self.client.get(path, headers=self.headers)
        self.assertEqual(response.json(), {"state": "failed"})

    async def test_seedance_image_payloads(self):
        response = await self.post(mode="first", prompt="", images=[IMAGE])
        self.assertEqual(response.status_code, 202)
        body = json.loads(self.seen[-1].content)
        self.assertEqual(body["ratio"], "21:9")
        self.assertEqual([entry["role"] for entry in body["content"]], ["first_frame"])
        self.assertTrue(body["generate_audio"])
        response = await self.post(model=FLASH, mode="both", prompt="", images=[IMAGE, IMAGE], duration=30)
        self.assertEqual(response.status_code, 202)
        body = json.loads(self.seen[-1].content)
        self.assertEqual(body["ratio"], "adaptive")
        self.assertEqual([entry["role"] for entry in body["content"]], ["first_frame", "last_frame"])
        response = await self.post(model=FLASH, mode="reference", ratio="adaptive", images=[IMAGE] * 10)
        self.assertEqual(response.status_code, 202)
        body = json.loads(self.seen[-1].content)
        self.assertEqual(body["omni_reference_task_type"], "reference")
        self.assertEqual([entry["role"] for entry in body["content"][1:]], ["reference_image"] * 10)

    async def test_constraints_and_key(self):
        for changes in ({"mode": "last", "images": [IMAGE]}, {"duration": 30}, {"ratio": "7:9"},
                        {"model": FLASH, "resolution": "4k"}, {"prompt": "  "},
                        {"model": FLASH, "mode": "reference", "images": [IMAGE] * 11}):
            with self.subTest(changes=changes):
                response = await self.post(**changes)
                self.assertEqual(response.status_code, 400)
        response = await self.client.post("/api/generate", json=self.generation())
        self.assertIn("API Key", response.json()["detail"])
        self.assertEqual(self.seen, [])
        self.submit_error = "ModelNotOpen"
        response = await self.post()
        self.assertIn("尚未开通", response.json()["detail"])
        self.assertNotIn("private vendor message", response.text)

    async def test_minimax_payload_compatibility(self):
        model = video.MODELS["MiniMax-H3"]
        self.assertIn("last", model["modes"])
        shot = self.generation(model="MiniMax-H3", mode="last", ratio="16:9", generate_audio=False)
        payload = video.build_payload(shot, model, [IMAGE])
        self.assertEqual(payload["ratio"], "adaptive")
        self.assertEqual(payload["content"][1]["role"], "last_frame")
        self.assertNotIn("generate_audio", payload)


if __name__ == "__main__":
    unittest.main()
