const camera = { name: "camera", label: "运镜（可选）", example: "从中景缓慢推近到人物近景" };
const keep = { name: "keep", label: "保持一致（可选）", example: "人物的发型、深色外套和窗边的光线" };
const sound = { name: "sound", label: "声音或对白（可选）", example: "窗外有轻微雨声。人物低声说：\"雨快停了。\"" };

export const promptTemplates = {
  text: {
    title: "文生视频模板",
    fields: [
      { name: "action", label: "人物、场景和动作", example: "傍晚的站台上，一名穿蓝色雨衣的旅人收起伞，抬头望向进站的列车。", required: true },
      camera, sound,
    ],
  },
  first: {
    title: "首帧图生视频模板",
    start: "从首帧开始。",
    fields: [
      { name: "action", label: "接下来发生什么", example: "人物从窗边转身，拿起桌上的杯子，停下来看向门口。", required: true },
      camera, keep, sound,
    ],
  },
  last: {
    title: "尾帧图生视频模板",
    end: "结尾落在尾帧的姿态和构图。",
    fields: [
      { name: "opening", label: "开头是什么状态", example: "人物站在窗边，双手空着，桌上的杯子放在右手边。", required: true },
      { name: "action", label: "怎样到达尾帧", example: "人物转身坐下，拿起杯子，抬眼看向门口。", required: true },
      camera, keep, sound,
    ],
  },
  both: {
    title: "首尾帧图生视频模板",
    start: "从首帧的姿态和构图开始。",
    end: "结尾落在尾帧的姿态和构图。",
    fields: [
      { name: "action", label: "两张图之间发生什么", example: "人物缓慢转身，向桌子走两步，坐下时顺手拿起杯子。", required: true },
      camera, keep, sound,
    ],
  },
  reference: {
    title: "参考图生视频模板",
    fields: [
      { name: "action", label: "要生成什么画面", example: "雨夜咖啡馆内，主角坐在窗边，端起桌上的杯子，看向门口。", required: true },
      camera, keep, sound,
    ],
  },
};

function sentence(value) {
  return /[。！？.!?…]$/u.test(value) ? value : `${value}。`;
}

export function buildPrompt(template, values, references, seedance = false) {
  const lines = references.map((purpose, index) => sentence(seedance
    ? `参考图片${index + 1}中的${purpose}` : `<Picture ${index + 1}> 用于参考${purpose}`));
  const { opening, action, camera, keep, sound } = values;
  const shot = [template.start, opening && sentence(opening), sentence(action),
    camera && sentence(`镜头${camera}`), template.end].filter(Boolean).join("");
  lines.push(shot);
  if (keep) lines.push(sentence(`保留${keep}`));
  if (sound) lines.push(sentence(sound));
  return lines.join("\n");
}
