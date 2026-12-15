const $ = (s) => document.querySelector(s);
const svg = (id) => '<svg aria-hidden="true"><use href="#' + id + '"/></svg>';
const escapeText = (str) => {
  const el = document.createElement("span");
  el.textContent = str;
  return el.innerHTML;
};
const chat = $("#chat"),
  choices = $("#choices"),
  panel = $("#panel");
function buttons(selector) {
  return [...document.querySelectorAll(selector + " button")];
}
function press(selector, index) {
  buttons(selector).forEach((b, i) => b.setAttribute("aria-pressed", String(i === index)));
}
function switcher(selector, render, index = 0) {
  const update = (i) => {
    press(selector, i);
    render(i);
  };
  buttons(selector).forEach((b, i) => (b.onclick = () => update(i)));
  update(index);
}
// Only reveal unfinished community panels in the explicit design preview.
if (new URLSearchParams(location.search).get("preview") === "community") {
  $("#community").hidden = false;
}
const header = $("header");
const updateBar = () => header.classList.toggle("scrolled", window.scrollY > 32);
updateBar();
window.addEventListener("scroll", updateBar, { passive: true });

const scheme = $('[name="color-scheme"]');
const themes = ["light", "dark", "light dark"];
switcher(
  "#theme",
  (i) => {
    scheme.content = themes[i];
    try {
      localStorage.setItem("aidy-scheme", themes[i]);
    } catch {}
  },
  themes.indexOf(scheme.content),
);
switcher(
  "#modes",
  (i) => {
    $("#deliveryName").textContent = ["Aidy · 约定跟进", "安静时段 · 22:00 – 08:00", "静默模式"][i];
    $("#deliveryText").textContent = [
      "睡前想读的那几页，读到哪儿了？",
      "现在是休息时间，这条提醒不会发出。",
      "暂停主动联系。有事仍可以发消息。",
    ][i];
    $(".moon-scene").dataset.mode = i;
  },
  1,
);
switcher("#dates", (i) => {
  $("#thought").textContent = [
    "这周有三次，你都是从一句话开始的。今天也先写一句？",
    "你说晚上总写不动。下次换到午饭后，试试看？",
    "按你以前的习惯，午后先写十分钟，再挑图，可能更顺。要这样排吗？",
  ][i];
});
let tasks, active, view, timer, waiting, history, clock;
const at = (m) => String(Math.floor(m / 60) % 24).padStart(2, "0") + ":" + String(m % 60).padStart(2, "0");
const curr = () => tasks[active];
const time = () => at(clock);
const names = ["今天", "时间日志", "日记", "日报"];
function change(i) {
  view = i;
  press("#pages", i);
  $("#sectionTitle").textContent = names[i];
  $("#add").hidden = i !== 0;
  render();
}
buttons("#pages").forEach((b, i) => (b.onclick = () => change(i)));
function render() {
  const t = curr();
  const allDone = tasks.every((task) => task.done);
  const banner =
    '<div class="banner"><div class="live"><i></i>' +
    (waiting
      ? "已约好 · " + at(waiting.end) + " 跟进"
      : allDone
        ? "今天的计划已完成"
        : t.done
          ? "已完成"
          : t.asked
            ? "等待回复"
            : "Aidy 正在陪伴你") +
    "</div><h3>" +
    escapeText(t.name) +
    "</h3><p>" +
    (waiting
      ? "时间快进中，留意微信消息。"
      : t.done
        ? "已经记下这一步了。"
        : t.asked
          ? "进展怎么样？在对话里告诉我吧。"
          : "和我约个时间，我会回来问你。") +
    '</p><img alt="" width="520" height="515" src="companion.webp"><span class="glint"></span></div>';
  if (view === 0) {
    panel.innerHTML =
      banner +
      '<div class="list-title"><b>今日安排</b><small>含指尖时光示例</small><span>' +
      tasks.filter((task) => task.done).length +
      " / " +
      tasks.length +
      ' 已完成</span></div><div class="agenda">' +
      tasks
        .map(
          (task, i) =>
            '<button class="task ' +
            (task.done ? "finished" : "") +
            '" data-task="' +
            i +
            '" aria-pressed="' +
            (active === i) +
            '" ' +
            (waiting ? "disabled" : "") +
            "><i>" +
            (task.done ? svg("check") : "") +
            "</i><span>" +
            escapeText(task.name) +
            "</span><time>" +
            task.hour +
            "</time></button>",
        )
        .join("") +
      "</div>";
    panel.querySelectorAll("[data-task]").forEach(
      (btn, i) =>
        (btn.onclick = () => {
          active = i;
          render();
          ask();
          revealChat();
        }),
    );
    return;
  }
  const items = history
    .map(
      (item) =>
        '<div class="record"><time>' +
        item.time +
        "</time><div>" +
        escapeText(item.name) +
        "<small>" +
        item.state +
        "</small></div></div>",
    )
    .join("");
  if (view === 1) {
    panel.innerHTML =
      '<div class="journal"><h3>今天的时间线</h3><p>只记发生过的事，计划单独列出。</p>' +
      items +
      "<h4>原定安排</h4>" +
      tasks.map((t) => "<p>" + t.hour + "　" + escapeText(t.name) + "</p>").join("") +
      "</div>";
  } else if (view === 2) {
    const diary = [...history]
      .reverse()
      .map((h) => "<p><time>" + h.time + "</time>　" + escapeText(h.name) + " · " + h.state + "</p>")
      .join("");
    panel.innerHTML =
      '<div class="journal"><h3>当日回顾</h3><p>次日整理示例 · 根据本次体验生成</p><div class="diary">' +
      diary +
      "</div>" +
      "<h4>关于日记</h4><p>开启每日报表后，有记录却没写日记的日子，Aidy 会在次日补一份本地回顾，已有日记会保留。</p></div>";
  } else {
    panel.innerHTML =
      '<div class="journal"><h3>一天的足迹</h3><p>本次体验 · 原定安排与确认完成分开统计。</p><div class="stats">' +
      ["原定安排", "已完成", "跟进次数"]
        .map(
          (label, i) =>
            "<div><b>" +
            [tasks.length, tasks.filter((t) => t.done).length, history.filter((h) => h.follow).length][i] +
            "</b>" +
            label +
            "</div>",
        )
        .join("") +
      '</div><button class="report" data-image="report.png" aria-label="放大独立日报样张"><img src="report.png" alt="独立的桌面日报样张" width="1080" height="1083"><span>桌面日报样张 · 独立示例 ' +
      svg("expand") +
      "</span></button></div>";
  }
}
function say(text, mine = false) {
  const row = document.createElement("div");
  row.className = "message" + (mine ? " mine" : "");
  const av = new Image(33, 33);
  av.alt = mine ? "我" : "Aidy";
  av.src = mine ? "me.png" : "aidy.svg";
  const bubble = document.createElement("div");
  bubble.textContent = text;
  row.append(av, bubble);
  chat.append(row);
  chat.scrollTop = chat.scrollHeight;
}
function stamp() {
  const el = document.createElement("time");
  el.textContent = time();
  chat.append(el);
}
function options(labels, callback, hint = "", focus = false) {
  choices.replaceChildren();
  if (hint) {
    const text = document.createElement("small");
    text.textContent = hint;
    choices.append(text);
  }
  labels.forEach((label, i) => {
    const btn = document.createElement("button");
    btn.textContent = label;
    btn.onclick = () => callback(i);
    choices.append(btn);
  });
  if (focus) choices.querySelector("button").focus({ preventScroll: true });
}
function revealChat() {
  if (matchMedia("(max-width:760px)").matches) $("#messenger").scrollIntoView({ block: "center" });
}
function ask() {
  const t = curr();
  if (t.asked) {
    showQuestion(false);
    return;
  }
  chat.replaceChildren();
  stamp();
  if (t.done) {
    say("「" + t.name + "」已经完成了。辛苦啦！");
    options(["看时间日志", "再约一件事"], (i) => (i ? openForm() : showRecords()));
    return;
  }
  say(t.prompt || "我想做「" + t.name + "」。", true);
  say(t.lead || "好，先试着做一小步。我多久后来问你？");
  options(["5 分钟", "10 分钟", "25 分钟"], (i) => schedule([5, 10, 25][i]), "选择跟进时间 · 3 秒快进");
}
function schedule(minutes) {
  if (waiting) return;
  const t = curr();
  t.asked = false;
  waiting = { end: clock + minutes };
  history.unshift({ time: time(), name: t.name, state: "约好 " + at(waiting.end) + " 回来跟进" });
  $("#add").disabled = true;
  chat.replaceChildren();
  stamp();
  say("好，" + minutes + " 分钟后问我。", true);
  say(at(waiting.end) + " 见。你先忙，我记着呢。");
  render();
  let left = 3;
  options(["现在快进 →"], finish, "模拟等待 · 3 秒", true);
  timer = setInterval(() => {
    left--;
    if (left <= 0) return finish();
    choices.querySelector("small").textContent = "模拟等待 · " + left + " 秒";
  }, 1000);
  function finish() {
    if (!waiting) return;
    clearInterval(timer);
    const moveFocus = choices.contains(document.activeElement);
    clock = waiting.end;
    waiting = null;
    t.asked = true;
    $("#add").disabled = false;
    history.unshift({ time: time(), name: t.name, state: "Aidy 主动跟进", follow: true });
    render();
    showQuestion(moveFocus);
  }
}
function showQuestion(moveFocus) {
  const t = curr();
  chat.replaceChildren();
  stamp();
  say(t.follow || "到时间了。「" + t.name + "」有进展吗？");
  options([t.success || "做完了", "还卡着"], reply, "试着回复 Aidy", moveFocus);
}
function showRecords() {
  change(1);
  $("#workspace").scrollIntoView({ block: "center" });
}
function reply(blocked) {
  const t = curr();
  t.asked = false;
  say(blocked ? "还卡着，不知道怎么开始。" : t.reply || "做好啦！", true);
  if (blocked) {
    say(t.hint || "把它拆小一点，只做两分钟能做完的那一步。要再约一次吗？");
    options(["再给我 5 分钟", "时间日志"], (i) => (i ? showRecords() : schedule(5)), "", true);
  } else {
    t.done = true;
    say("记下了！这一步是你自己走完的。");
    options(["查看时间日志", "再约一件事"], (i) => (i ? openForm() : showRecords()), "", true);
  }
  history.unshift({ time: time(), name: t.name, state: blocked ? "遇到困难，重新拆解" : "本人确认完成" });
  render();
}
function reset() {
  clearInterval(timer);
  waiting = null;
  active = 0;
  clock = 840;
  $("#add").disabled = false;
  tasks = [
    {
      hour: "14:00",
      name: "写作品集的第一句话",
      prompt: "作品集打开半小时了，还是空白。",
      lead: "先写一句就好。你想让我多久后回来问你？",
      follow: "到时间啦，第一句写出来了吗？",
      success: "写出来了",
      reply: "写了！我做了一个会回来找你的 AI。",
      hint: "先填一个空吧。「我做 Aidy，是因为____。」",
    },
    {
      hour: "15:00",
      name: "挑选项目截图",
      prompt: "截图太多了，怎么选啊？",
      lead: "先挑最能看懂功能的那一张。多久后咱们再看？",
      follow: "选出第一张截图了吗？",
      hint: "想象只能给朋友看一张。试试把主界面放进去？",
    },
    {
      hour: "16:00",
      name: "整理项目介绍",
      prompt: "项目介绍要写好多，不想动笔。",
      lead: "先说清楚是给谁用的，好吗？我过多久回来？",
      follow: "项目介绍写得怎么样了？",
      hint: "先写「它是给常常忘了回到任务的人用的」。",
    },
  ];
  history = [
    { time: "13:30", name: "打开作品集文档", state: "示例活动" },
    { time: "13:00", name: "收集项目素材", state: "13:00 – 13:30 · 30 分钟" },
  ];
  change(0);
  ask();
}
$("#reset").onclick = () => {
  reset();
  $("#taskForm").reset();
};
function openForm() {
  if (!waiting) $("#newTask").showModal();
}
$("#add").onclick = openForm;
$(".cancel").onclick = () => $("#newTask").close();
$("#taskForm").onsubmit = (e) => {
  e.preventDefault();
  const name = $("#task").value.trim(),
    delay = Number($("#delay").value);
  if (waiting || !name) return;
  tasks.unshift({ hour: time(), name });
  active = 0;
  $("#newTask").close();
  e.target.reset();
  change(0);
  revealChat();
  schedule(delay);
};
reset();
$("#try").onclick = (e) => {
  e.preventDefault();
  const messenger = $("#messenger");
  messenger.focus({ preventScroll: true });
  messenger.scrollIntoView({ block: "center" });
  if (!waiting) {
    change(0);
    $("#messenger").classList.remove("nudge");
    requestAnimationFrame(() => requestAnimationFrame(() => $("#messenger").classList.add("nudge")));
  }
};
const video = $("video"),
  film = $("#film"),
  zoom = $("#zoom");
$("#watch").onclick = () => {
  film.showModal();
  if (!video.src) video.src = "Aidy.mp4";
  video.play().catch(() => {});
};
film.onclose = () => video.pause();
document.addEventListener("click", (e) => {
  const b = e.target.closest("[data-image]");
  if (!b) return;
  const img = $("#zoom img");
  img.alt = b.getAttribute("aria-label");
  img.src = b.dataset.image;
  zoom.showModal();
});
for (const modal of [film, zoom]) {
  modal.querySelector(".close").onclick = () => modal.close();
  modal.onclick = (e) => {
    if (e.target !== modal) return;
    const r = modal.getBoundingClientRect();
    if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) modal.close();
  };
}
