import { FFmpeg } from "/vendor/ffmpeg/index.js";

function canvas({ ratio, resolution }) {
  const [width, height] = ratio.split(":").map(Number);
  const short = { "480p": 480, "768p": 720, "720p": 720, "2k": 1080, "1080p": 1080, "4k": 1080 }[resolution.toLowerCase()];
  const scale = short / Math.min(width, height);
  return [Math.round(width * scale / 2) * 2, Math.round(height * scale / 2) * 2];
}

export async function assemble(clips, settings, report) {
  const ffmpeg = new FFmpeg();
  const [width, height] = canvas(settings);
  const picture = `scale=${width}:${height}:force_original_aspect_ratio=decrease:force_divisible_by=2,`
    + `pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=24`;
  try {
    report("正在载入合成组件…");
    await ffmpeg.load({
      coreURL: "/vendor/ffmpeg-core/ffmpeg-core.js",
      wasmURL: new URL("/vendor/ffmpeg-core/ffmpeg-core.wasm", location.href).href,
    }, { signal: AbortSignal.timeout(90000) });
    const listing = [];
    for (const [index, clip] of clips.entries()) {
      report(`正在处理第 ${index + 1} / ${clips.length} 个镜头…`);
      const input = "input.mp4";
      const info = "input.json";
      const segment = `shot-${index}.mp4`;
      await ffmpeg.writeFile(input, new Uint8Array(await clip.arrayBuffer()));
      let metadata;
      try {
        await ffmpeg.ffprobe([
          "-v", "error", "-show_entries", "stream=codec_type,duration:format=duration",
          "-of", "json", input, "-o", info,
        ]);
        metadata = JSON.parse(await ffmpeg.readFile(info, "utf8"));
      } catch {
        throw new Error(`第 ${index + 1} 个镜头无法读取。`);
      }
      const { streams = [], format } = metadata;
      const video = streams.find((stream) => stream.codec_type === "video");
      const duration = Number(video?.duration) || Number(format?.duration);
      if (!video || !(duration > 0)) throw new Error(`第 ${index + 1} 个镜头的画面或时长无效。`);
      const hasAudio = streams.some((stream) => stream.codec_type === "audio");
      const inputs = hasAudio ? ["-i", input] : ["-i", input, "-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo"];
      const encoded = await ffmpeg.exec([
        "-v", "error", "-threads", "1", "-filter_threads", "1", ...inputs,
        "-map", "0:v:0", "-map", hasAudio ? "0:a:0" : "1:a:0", "-vf", picture,
        "-af", "apad", "-t", duration.toFixed(6), "-c:v", "libx264", "-threads", "1",
        "-preset", "ultrafast", "-crf", "19", "-pix_fmt", "yuv420p",
        "-c:a", "aac", "-ar", "48000", "-ac", "2", segment,
      ]);
      if (encoded !== 0) throw new Error(`第 ${index + 1} 个镜头无法转码。`);
      await ffmpeg.deleteFile(input);
      await ffmpeg.deleteFile(info);
      listing.push(`file '${segment}'`);
    }
    report("正在拼接 MP4…");
    await ffmpeg.writeFile("clips.txt", new TextEncoder().encode(listing.join("\n") + "\n"));
    const merged = await ffmpeg.exec([
      "-v", "error", "-f", "concat", "-safe", "1", "-i", "clips.txt",
      "-c", "copy", "-movflags", "+faststart", "finished.mp4",
    ]);
    if (merged !== 0) throw new Error("无法拼接这些镜头。");
    return new Blob([await ffmpeg.readFile("finished.mp4")], { type: "video/mp4" });
  } finally {
    ffmpeg.terminate();
  }
}
