// Deterministic 1920 × 1080 motion design. All times in seconds.
const cv = document.createElement("canvas"),
  c = cv.getContext("2d", { alpha: false });
cv.width = 1920;
cv.height = 1080;
c.imageSmoothingQuality = "high";
const ink = "#123c33",
  muted = "#55716b",
  sun = "#ffdf80",
  green = "#21624c",
  cream = "#fffdf5",
  mint = "#d4f3df";
const art = {};
window.ready = Promise.all(
  ["aidy.png", "me.png", "hills.webp", "report.png", "desktop.png"].map(async (name) => {
    const im = new Image();
    im.src = "../site/" + name;
    await im.decode();
    art[name.split(".")[0]] = im;
  }),
);
const clamp = (v) => Math.max(0, Math.min(v, 1));
const ease = (t) => ((t = clamp(t)), t * t * (3 - 2 * t));
const out = (t) => 1 - (1 - clamp(t)) ** 4;
function layer(x, y, scale, alpha, fn, angle = 0) {
  if (alpha <= 0 || scale <= 0) return;
  c.save();
  c.translate(x, y);
  c.rotate(angle);
  c.scale(scale, scale);
  c.globalAlpha *= clamp(alpha);
  fn();
  c.restore();
}
function box(x, y, w, h, r, col, shadow = false) {
  c.save();
  if (shadow) {
    c.shadowColor = "#13392d27";
    c.shadowBlur = 54;
    c.shadowOffsetY = 24;
  }
  c.fillStyle = col;
  c.beginPath();
  c.roundRect(x, y, w, h, r);
  c.fill();
  c.restore();
}
function circle(x, y, r, col) {
  c.beginPath();
  c.arc(x, y, r, 0, Math.PI * 2);
  c.fillStyle = col;
  c.fill();
}
function txt(str, x, y, size, color = ink, weight = 600, align = "left") {
  c.textAlign = align;
  c.textBaseline = "middle";
  c.fillStyle = color;
  c.font = weight + " " + size + 'px Inter, "Microsoft YaHei", sans-serif';
  c.fillText(str, x, y);
}
function pic(im, x, y, w, h, r = 0) {
  c.save();
  c.beginPath();
  c.roundRect(x, y, w, h, r);
  c.clip();
  c.drawImage(im, x, y, w, h);
  c.restore();
}
function bg(t, a = "#e1f5e9", b = "#fff6d9") {
  let g = c.createLinearGradient(320 + 220 * Math.sin(t * 0.5), 0, 1450, 1080);
  g.addColorStop(0, a);
  g.addColorStop(0.54, "#fffcf4");
  g.addColorStop(1, b);
  box(0, 0, 1920, 1080, 0, g);
}
function show(t, x, y, fn) {
  let a = out(t / 0.62);
  layer(x, y + 48 * (1 - a), 0.96 + a * 0.04, t / 0.27, fn);
}
function page(t, tag, title, sub) {
  show(t, 132, 346, () => {
    box(0, -25, 54, 7, 4, green);
    txt(tag, 76, -24, 30, green, 600);
    title.split("|").forEach((s, i) => txt(s, 0, 99 + i * 112, 87));
  });
  if (sub)
    show(t - 0.37, 132, 680, () => sub.split("|").forEach((s, i) => txt(s, 0, 55 * i, 35, muted, 400)));
}
function brand(x, y, s) {
  pic(art.aidy, x, y, 76 * s, 76 * s);
  txt("Aidy", x + 94 * s, y + 40 * s, 56 * s, ink, 700);
}
function timeText(t) {
  return "14:" + String(Math.round(10 * ease(t))).padStart(2, "0");
}
function msg(t, y, lines, mine = false) {
  if (t < 0) return;
  let w =
    Math.max(
      ...lines.map((s) => {
        c.font = '400 39px Inter,"Microsoft YaHei"';
        return c.measureText(s).width;
      }),
    ) + 68;
  let h = 44 + lines.length * 58;
  let v = clamp(t / 0.43),
    s = 1 - Math.exp(-6 * v) * Math.cos(v * 8);
  layer(mine ? 463 : -463, y + 28 * (1 - out(v)), 0.81 + 0.19 * s, v * 3, () => {
    if (mine) pic(art.me, -78, 0, 78, 78, 13);
    else pic(art.aidy, 0, 0, 78, 78);
    let x = mine ? -106 - w : 106,
      fill = mine ? "#9eea78" : "#fff";
    box(x, 0, w, h, 19, fill);
    layer(mine ? -106 : 106, 38, 1, 1, () => box(-10, -10, 20, 20, 3, fill), 0.785);
    lines.forEach((l, i) => txt(l, x + 34, 52 + i * 58, 39, "#1e2a25", 400));
  });
}
function chat(t, after) {
  let zoom = 1.125 - 0.12 * ease(t / 3.4) + 0.065 * ease((t - 4.3) / 3.5);
  layer(960, 545 + (1 - out(t / 0.6)) * 150, zoom, 1, () => {
    box(-530, -446, 1060, 893, 59, "#fafafa", true);
    box(-516, -432, 1032, 865, 48, "#ededed");
    txt("‹", -462, -363, 68, ink, 400);
    txt("Aidy", 0, -359, 43, "#141a17", 600, "center");
    txt("•••", 390, -359, 29);
    box(-514, -306, 1028, 2, 0, "#ddd");
    txt(after ? "14:10" : "14:00", 0, -254, 31, "#858b88", 400, "center");
    if (!after) {
      msg(t - 0.65, -194, ["作品集还没动？先写一句，好吗？"]);
      msg(t - 2.68, -48, ["好，大概要多久？"], true);
      msg(t - 4.47, 98, ["先试十分钟。我到点来问你。"]);
      msg(t - 6.63, 244, ["好，14:10 提醒我。"], true);
    } else {
      msg(t - 0.55, -157, ["十分钟到。第一句写出来了吗？"]);
      msg(t - 3, 12, ["写了！", "「我做了一个会回来找你的 AI。」"], true);
      msg(t - 4.75, 224, ["这句就很好。"]);
    }
  });
}
function open(t) {
  pic(art.hills, 0, 0, 1920, 1080);
  layer(960, 534, 1 + 0.14 * ease(t / 4), 1, () => {
    box(-538, -262, 1076, 524, 42, "#fffef9", true);
    for (let i = 0; i < 3; i++) circle(-478 + i * 33, -206, 10, ["#ef947a", "#f4cc70", "#87c39f"][i]);
    txt("作品集  /  项目介绍", 413, -206, 25, muted, 500, "right");
    box(-536, -153, 1072, 2, 0, "#eceee7");
    let l = "打开文档，第 40 分钟。".slice(0, Math.floor(out((t - 0.58) / 1.6) * 13));
    txt(l, -448, -30, 65);
    if (t % 1 < 0.54) box(-445 + c.measureText(l).width, -68, 5, 76, 2, green);
    show(t - 2.1, -446, 113, () => txt("正文依然是 0 个字。", 0, 0, 43, muted, 400));
  });
}
function timer(t) {
  let p = ease((t - 0.35) / 3.1);
  layer(960, 540, 0.65 + 0.35 * out(t / 0.7), 1, () => {
    circle(0, 0, 438, "#ffffffaf");
    circle(0, 0, 397, "#f9fbef");
    for (let i = 0; i < 120; i++) {
      layer(
        0,
        0,
        1,
        1,
        () => box(-3, -400, 6, i % 5 ? 22 : 42, 4, i / 120 < p ? green : "#cbdacf"),
        (i * Math.PI) / 60,
      );
    }
    c.beginPath();
    c.lineWidth = 15;
    c.strokeStyle = "#eeb64b";
    c.lineCap = "round";
    c.arc(0, 0, 325, -Math.PI / 2, 2 * Math.PI * p - Math.PI / 2);
    c.stroke();
    txt("约好的十分钟", 0, -114, 39, green, 600, "center");
    txt(timeText((t - 0.35) / 3.1), 0, 30, 141, ink, 700, "center");
    pic(art.aidy, -40, 141, 80, 80);
  });
}
function card(t, isLog) {
  if (!isLog && t < 1.9) {
    const z = out(t / 1.86);
    layer(960 - 123 * z, 540 + 145 * z, 1.025 + 0.52 * z, 1, () => {
      box(-640, -440, 1280, 880, 23, "white", true);
      pic(art.desktop, -640, -440, 1280, 880, 23);
    });
    return;
  }
  if (!isLog) t -= 1.9;
  page(t, isLog ? "02    时间日志" : "01    指尖时光", isLog ? "刚才，" : "今天，", "");
  show(t, 132, 557, () => txt(isLog ? "做了什么？" : "打算做什么？", 0, 0, 87));
  show(t - 0.28, 132, 685, () =>
    txt(isLog ? "把做过的事，按时间记下来。" : "接入日程，跟进今天的安排。", 0, 0, 36, muted, 400),
  );
  layer(1290, 540, 0.96 + 0.05 * ease(t / 5), 1, () => {
    box(-469, -395, 938, 790, 52, "white", true);
    txt(isLog ? "我的时间线" : "今天的计划", -400, -300, 53);
    txt("05 / 18", 400, -300, 35, muted, 500, "right");
    let tasks = isLog
      ? ["写下作品集的第一句话", "挑选项目截图", "整理项目介绍"]
      : ["作品集开头", "整理项目介绍", "发给朋友试读"];
    for (let i = 0; i < 3; i++)
      show(t - 0.54 - i * 0.46, -399, -205 + 164 * i, () => {
        box(0, 0, 798, 139, 26, [mint, "#fff0c9", "#ece6fb"][i]);
        box(26, 29, 7, 81, 4, ["#429974", "#ecb23d", "#9071c9"][i]);
        txt(
          (isLog ? ["14:00 – 14:10", "14:10 – 14:35", "15:00 – 15:30"] : ["14:00", "15:00", "16:00"])[i],
          60,
          40,
          29,
          muted,
        );
        txt(tasks[i], 60, 93, 38);
        if (isLog) txt([10, 25, 30][i] + " 分钟", 750, 69, 33, green, 600, "right");
      });
    show(t - 2.1, -394, 317, () => {
      txt(isLog ? "已记录  1 小时 05 分钟" : "下次跟进    14:10", 0, 0, 34, green);
      if (isLog) {
        let x = 435;
        [10, 25, 30].forEach((v, i) => {
          box(x, -11, 5 * v * out((t - 2.1) / 1.1), 22, 9, ["#429974", "#efbf51", "#b6a0e0"][i]);
          x += 5 * v + 8;
        });
      } else {
        let v = ease((t - 2.1) / 0.5);
        box(682, -30, 113, 60, 30, v === 1 ? green : "#ddd");
        circle(714 + 50 * v, 0, 22, "white");
      }
    });
    if (!isLog)
      layer(
        854 - 489 * out((t - 0.96) / 1.05) + 230 * ease((t - 2.7) / 0.9),
        447 - 130 * out((t - 1.1) / 1.05) + 260 * ease((t - 2.7) / 0.8),
        1,
        clamp((t - 1) * 4) * (1 - ease((t - 2.7) / 0.5)),
        () => {
          let p = clamp((t - 2.1) / 0.6);
          circle(0, 0, 65 * p, "rgba(50,140,100," + 0.4 * (1 - p) + ")");
          c.fillStyle = ink;
          c.fill(new Path2D("M0 0L10 68L27 48L42 76L54 69L39 42L67 41Z"));
        },
      );
  });
}
function diary(t) {
  page(t, "03    日记与报表", "昨天的事，|今天能翻到。", "开启每日报表，有记录的日子，|次日会在本地汇总。");
  const p = ease((t - 3.44) / 0.8);
  layer(1300 - 60 * p, 545, 0.94 - 0.075 * p, 1, () => {
    layer(
      0,
      0,
      1,
      1 - p,
      () => {
        box(-460, -351, 920, 702, 44, "white", true);
        txt("当日回顾", -391, -250, 59);
        txt("本地整理", 390, -250, 35, green, 500, "right");
        [
          "14:00    原定安排    作品集开头",
          "14:00    时间线        写下第一句话",
          "14:10    时间线        挑选项目截图",
          "15:00    时间线        整理项目介绍",
        ].forEach((s, i) => show(t - 0.6 - i * 0.28, -388, -119 + i * 93, () => txt(s, 0, 0, 37, ink, 400)));
        show(t - 2.08, -390, 252, () => txt("缺少日记时，自动补一份回顾。", 0, 0, 33, green));
      },
      -0.055 * p,
    );
    layer(
      0,
      68 * (1 - p),
      0.93 + 0.07 * p,
      p,
      () => {
        box(-540, -541, 1080, 1083, 40, "white", true);
        pic(art.report, -540, -541, 1080, 1083, 40);
      },
      0.08 * (1 - p),
    );
  });
}
function habits(t, i) {
  const days = ["7 天后", "半个月后", "一个月后"];
  const advice = [
    ["这周有三次，你都是从一句话开始的。", "今天也先写一句？"],
    ["你说晚上总写不动。", "下次换到午饭后，试试看？"],
    ["按你以前的习惯，午后先写十分钟，", "再挑图，可能更顺。要这样排吗？"],
  ];
  show(t, 960, 179, () => txt("长期陪伴   /   愿景演示", 0, 0, 34, sun, 600, "center"));
  show(t, 960, 356, () => txt(days[i], 0, 0, 126, cream, 700, "center"));
  for (let j = 0; j < 30; j++) {
    const on = j < [7, 15, 30][i] && j >= 0 && j < [0, 7, 15][i] + 40 * t;
    box(379 + 39 * j, 501, 29, 14, 7, on ? sun : "#ffffff35");
  }
  layer(960, 642, 1.2, 1, () => msg(t - 1.05, 0, advice[i]));
}
function end(t) {
  pic(art.hills, 0, 0, 1920, 1080);
  show(t, 960, 258, () => brand(-182, -60, 1.67));
  show(t - 0.43, 960, 468, () => txt("十分钟后，我再来找你。", 0, 0, 94, ink, 700, "center"));
  show(t - 1.04, 960, 607, () => txt("在微信里主动跟进的 AI 伙伴", 0, 0, 43, ink, 500, "center"));
}
const scenes = [
  [0, open],
  [4, (t) => chat(t, false)],
  [12, timer],
  [16, (t) => chat(t, true)],
  [22, (t) => card(t, false)],
  [28, (t) => card(t, true)],
  [34, diary],
  [41, (t) => habits(t, 0)],
  [45.5, (t) => habits(t, 1)],
  [50, (t) => habits(t, 2)],
  [55, end],
];
function scene(id, dt) {
  c.save();
  let night = id >= 7 && id <= 9;
  if (night) box(0, 0, 1920, 1080, 0, ink);
  else if (id > 0 && id < 10) bg(dt, id === 6 ? "#e2ddf7" : "#d6f2e8");
  scenes[id][1](dt);
  if (id === 4 && dt < 1.9) {
    box(559, 903, 802, 98, 49, ink);
    txt("Windows 控制中心    /    示例数据", 960, 951, 40, cream, 600, "center");
  }
  if (id >= 1 && id <= 6 && !(id === 4 && dt < 1.9)) {
    brand(66, 53, 0.72);
    txt(id === 4 || id === 5 ? "轻量交互示意" : "情境演示", 1840, 82, 26, muted, 500, "right");
  }
  c.restore();
}
window.frame = (t, quality = 0.94) => {
  const id = scenes.findLastIndex(([s]) => t >= s),
    dt = t - scenes[id][0];
  if (id && [1, 4, 6, 7, 10].includes(id) && dt < 0.43) {
    let p = ease(dt / 0.43);
    scene(id - 1, t - scenes[id - 1][0]);
    c.save();
    c.beginPath();
    c.rect(1920 * (1 - p), 0, 1920 * p, 1080);
    c.clip();
    c.translate(1920 * (1 - p), 0);
    scene(id, dt);
    c.restore();
  } else scene(id, dt);
  return cv.toDataURL("image/jpeg", quality).split(",")[1];
};
