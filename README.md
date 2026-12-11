# 分镜工坊

新建镜头、填写提示词，从项目素材库选择首帧、尾帧或参考图。每个镜头可以重复生成并选用任意成功版本。选好后按镜头顺序在浏览器内合成 MP4，成片可预览或下载。

新镜头默认 15 秒，时长可在镜头内修改。已完成的视频版本可单独下载，也可删除。选中镜头后点「插入视频」，可把当前浏览器能播放的 MP4、MOV 或 WebM 放到它后面。上传的视频保存在浏览器并直接进入合成顺序。选中任一镜头或上传视频，点「↑」「↓」调整位置。

## 运行

需要 Python 3.12、uv 和 npm。FFmpeg 的浏览器版由项目依赖提供。

```sh
uv sync
npm ci
uv run uvicorn app:app --host 127.0.0.1 --port 1244 --no-access-log
```

浏览器访问 http://127.0.0.1:1244。示例配置启用了中国大陆 MiniMax 和火山方舟 Seedance，可在「视频模型设置」选模型并填写各自的 API Key。

局域网使用时，将 `--host` 改为服务所在电脑的局域网 IP。设备可以直接用该 IP 和端口打开分镜工坊。

## 图片生成视频的提示词模板

在镜头中选择「首帧」「尾帧」「首尾帧」或「参考图」，点击提示词旁的「提示词模板」。按输入框里的例子填写，生成的提示词可以继续编辑。原提示词有内容时，新内容会追加。

- **首帧、尾帧、首尾帧**分别填写开场之后的动作、怎样到达结尾，以及两张图之间的连续动作。运镜、需要保持的细节和声音可按需填写。[MiniMax H3 关键帧提示词指南](https://huggingface.co/MiniMaxAI/MiniMax-H3/blob/main/docs/VIDEO_PROMPT_WRITING_GUIDE_base_en.md) · [Google Cloud 图生视频指南](https://docs.cloud.google.com/gemini-enterprise-agent-platform/models/video/best-practice#image-to-video)
- **参考图**先选素材，再填写每张图的用途，例如图 1 参考发型和服装，图 2 参考场景布局。模板按素材顺序插入 `<Picture 1>`、`<Picture 2>` 等引用。移除参考图后请核对提示词中的编号。[MiniMax H3 参考图提示词指南](https://huggingface.co/MiniMaxAI/MiniMax-H3/blob/main/docs/VIDEO_PROMPT_WRITING_GUIDE_ref_en.md)

## 火山方舟 Seedance

1. 在火山方舟 [开通所选模型](https://ark.volcengine.com/region:cn-beijing/openManagement)，再到 [API Key 管理](https://ark.volcengine.com/region:cn-beijing/apikey) 创建密钥。实际开通条件以 [火山方舟文档](https://docs.volcengine.com/docs/ark/create-video-generation-task-api?lang=zh) 为准。
2. 在「视频模型设置」选 Seedance，保留预填的 API 地址，填写方舟 API Key 并保存。保存设置不会提交任务。首次试用可以选 720p，添加一个 4 秒的文生视频镜头。
3. 在分镜里可选文生视频、首帧、首尾帧或参考图，可按镜头开关同步声音、指定画面比例。新镜头仍默认 15 秒。切换模型后，分镜会显示新模型的可选方式和时长。已有提示词、素材和视频版本会保留。

| 模型 | 单镜时长 | 分辨率 | 参考图上限 |
| --- | --- | --- | --- |
| Seedance 2.0 | 4–15 秒 | 480p、720p、1080p、4K | 9 |
| Seedance 2.0 Fast / Mini | 4–15 秒 | 480p、720p | 9 |
| Seedance 2.5 | 4–30 秒 | 480p、720p、1080p、4K | 30 |
| Seedance 2.5 Flash | 4–30 秒 | 480p、720p | 10 |

Seedance 2.5 系列的首帧和首尾帧镜头按首帧自动适配比例。参考图模板用「图片1」「图片2」指代对应素材，按顺序描述人物、场景或道具的参考用途。模型会根据提示词生成声音，可关闭此选项。当前生成输入支持文字和图片。参考视频、参考音频、方舟人像素材 ID 暂未接入，工具栏的「插入视频」继续用于本地拼接。火山方舟限制直接上传含真人脸的素材，请按方舟的素材规则使用。[Seedance 提示词指南](https://docs.volcengine.com/docs/ark/seedance-2-0-prompt-guide?lang=zh)

2.0 的 4K 以及 2.5 的 1080p、4K 使用 HEVC，预览依赖设备和浏览器支持。4K 镜头可单独下载原片，合成按短边 1080 像素输出。合成画幅仍由「视频模型设置」的比例决定。

## 视频服务配置

「视频模型设置」用同一个列表选择所有已启用的模型。选中模型后可核对实际提交的模型 ID、视频 API 地址和提交接口。重新打开会回填上次保存的模型、地址、分辨率和画面比例，并带出该地址在此浏览器保存的 API Key。密钥默认遮挡，可点「显示密钥」核对。默认地址可使用服务端密钥，备用地址使用各自在网页填入的密钥。提示词、时长和素材按镜头填写。

从 [providers.example.toml](providers.example.toml) 复制一份 `providers.toml` 并按实际部署填写。也可以用 `SHOT_STUDIO_CONFIG` 指向指定的 TOML 文件。修改后重启分镜工坊。

- `[providers.minimax]`、`[providers.local]` 和 `[providers.ark]` 分别配置官方 MiniMax、自建 H3 和火山方舟。使用旧版 `providers.toml` 的部署可把示例里的 `[providers.ark]` 及其模型配置加入现有文件。每个服务有独立的密钥来源、接口和可选模型。`base_url` 填默认的 HTTPS 服务地址，留空可停用该服务。可在 `base_urls` 添加其他使用同一协议的地址，保存后重启服务即可在网页中选用。
- `key_file` 指向存放 API Key 的文本文件，支持绝对路径和相对于 TOML 文件的路径。也可用 `key_env` 指定密钥环境变量，或在网页选中模型后填写该服务的浏览器密钥。模板里的 `base_url_env` 和 `key_file_env` 可保留旧环境变量的覆盖行为，按文件配置时可以删除这两项。
- 每个模型可独立设置分辨率、时长范围、图片上限和附加请求参数。模板里的自建 H3 文生视频和关键帧使用快速模式，参考图使用标准模式。方舟也可用 `ARK_API_KEY` 或 `SHOT_ARK_KEY_FILE` 配置服务端密钥。通过方舟 Endpoint ID 调用时，可在对应模型配置里填 `request_model`。
- 官方 MiniMax 的 `result_hosts` 是临时下载地址允许使用的域名。自建 H3 的 `result_path` 是同一 API 上需要授权的下载路径。保留现有的 `task_prefix`、`key_header` 和 `key_storage` 可继续查询旧任务并使用浏览器已保存的密钥。

`providers.toml` 在 Git 忽略列表里。启停分镜工坊只控制本机进程，视频服务按各自的方式部署和运行。

本地可运行 `uv run python -m unittest discover -s tests`，使用模拟火山方舟接口验证提交、查询和视频回传。测试不会访问计费接口。

## 浏览器数据

- 每个浏览器和访问地址有自己的项目。分镜、项目素材、视频版本、成片和模型设置保存在该浏览器。清除网站数据会删除项目。作品可以从「合成记录」下载。
- 项目素材库支持保存普通文件。JPG、PNG 和 WebP 图片可用于多个镜头。只有点击生成时选择的参考图片和提示词会经服务转发给选中的生成服务。生成视频只经分镜工坊流式回传，工坊服务器不写入这些数据或工作文件。生成服务仍会接收生成请求并按自己的规则处理。浏览器会在任务成功后获取视频，方舟的临时视频链接有效期为 24 小时。[方舟查询任务文档](https://docs.volcengine.com/docs/ark/get-video-generation-task-api?lang=zh)
- 合成在当前浏览器运行。需要把页面保持开启到合成结束。浏览器设备的内存和磁盘空间影响可以处理的片长。
