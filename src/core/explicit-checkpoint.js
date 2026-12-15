const { DEFAULT_QUIET_HOURS, isWithinQuietHours } = require("./supervision-policy");

// Chinese time expressions. This parser is the accuracy boundary for the whole
// "just tell Aidy what you want" flow, so it errs on the side of recognising
// more phrasings, and the reply always echoes back the exact date and time it
// recorded so a mis-parse is immediately visible to the user.
const LOCAL_TIME_ZONE = "Asia/Shanghai";

const SHANGHAI_OFFSET_MS = 8 * 60 * 60_000;
const DAY_PART = /凌晨|半夜|早上|早晨|上午|中午|下午|傍晚|晚上|夜里|今晚|今早|明早|明晚/;

const CHINESE_DIGITS = Object.freeze({
  零: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9,
});

const RELATIVE_UNIT_MINUTES = Object.freeze({
  分钟: 1,
  分: 1,
  小时: 60,
  钟头: 60,
  刻钟: 15,
});

/**
 * Denial / quoting vocabulary. A message that *mentions* a time is not the same
 * as a message that *asks for a follow-up at* that time. Users routinely write
 * about the clock while complaining ("我没让你明天17:45来找我"), quoting a
 * schedule ("今天下午开会开到5点"), or referring to the past ("我8点起的").
 * Treating any of those as an arrangement produces a checkpoint that fires
 * later and cannot be withdrawn, which reads to the user as the assistant
 * inventing a promise they explicitly denied.
 *
 * Keep these anchored on first-person denial / quotation shapes so that a
 * genuine request that merely contains a negation still schedules (e.g.
 * "别忘了一小时后提醒我" must keep working).
 */
const DENIAL_PATTERNS = [
  /没\s*让\s*你/,
  /又\s*没\s*(让|叫)/,
  /谁\s*(让|叫)\s*你/,
  /(别|不要|不用|不必)\s*(再\s*)?(来|找|催|问|提醒|叫|喊)/,
  /(取消|删掉|删除|撤销|反悔|作废)\s*(掉)?\s*(这|那|刚才|之前)?\s*(条|个|次)?\s*(提醒|跟进|约定|安排|计划)?/,
  /我\s*(什么|啥)\s*时候\s*(让|说|要)\s*你/,
  /哪\s*(让|叫)\s*你/,
  /我\s*(没|并\s*没)\s*(说|约定|答应|同意)/,
];

/** Per-request vocabulary: the user is clearly asking for a future touch. */
const REQUEST_PATTERNS = [
  /(提醒|通知|叫|喊|催|问|查|找|监督|盯)\s*我/,
  /(我)?\s*(到|过)\s*(时候|会|点)?\s*(再)?\s*(说|看)/,
  /(记得|别忘|帮我)\s*(提醒|叫|问|看|查)/,
  /(找|问|查|提醒)\s*(一下)?\s*我/,
];

/** Past-tense or stative shapes: the user is describing, not arranging. */
const RETROSPECTIVE_PATTERNS = [
  /(?:[0-9零一二两三四五六七八九十半]+)\s*个?\s*(?:小时|分钟|钟头|刻钟|天)\s*(?:以|之)?前/,
  /(?:昨晚|昨天|前天|上周|当时|那时).{0,16}(?:点|时|[:：])/,
  /(?:点|时|[:：]\s*\d{1,2})[^，。！？,!?]{0,12}(?:还?没(?:有)?(?:睡|醒|起|吃|做|写|去|到|回|完成)|已经|才刚|去.{1,6}了)/,
  /(?:点|时|[:：]\s*\d{1,2})[^，。！？,!?]{0,20}(?:正常|奇怪|合理|对不对|不是吗|不是嘛)/,
  /我\s*[0-9一二两三四五六七八九十]{1,2}\s*(点|[:：][0-9]{1,2})\s*(就)?\s*(起|醒|睡|下班|回来|到|走|出门)/,
  /(已经|早就|刚刚|刚才)\s*[^，。！？,.!?]{0,12}(点|[:：][0-9]{1,2})/,
  /(开|上|考|忙)\s*(会|课|班|试)\s*(开)?\s*到\s*[0-9一二两三四五六七八九十]{1,2}\s*点/,
];

/**
 * Clock announcers: "现在下午5:45了" / "都十点多了". The user is telling the
 * time to make a point, not asking for anything at that time. Left unguarded,
 * "现在下午5:45了，怎么还刚醒" became a 17:45 follow-up the next day.
 */
const CLOCK_ANNOUNCEMENT_PATTERNS = [
  /^(现在|都|已经|这都)\s*[^，。！？,.!?]{0,6}[0-9一二两三四五六七八九十]{1,2}\s*(点|[:：][0-9]{1,2})/,
  /(现在|都|已经)\s*(上?午|下午|晚上|早上|凌晨)?\s*[0-9一二两三四五六七八九十]{1,2}\s*(点|[:：][0-9]{1,2})\s*(多|半)?\s*了/,
];

/**
 * Decides whether a message is an arrangement worth scheduling a follow-up for.
 * Returns { ok: true } when scheduling is allowed, otherwise { ok: false, reason }.
 *
 * Design note — this gate is deliberately *narrow*. Chinese rarely marks an
 * arrangement with an imperative verb: "我去吃饭了" and "上午8点半做计划" are
 * statements that still imply a follow-up, so requiring a request verb would
 * break the feature outright. What actually hurt users was a small, specific
 * set of shapes: denying/quoting the assistant ("我没让你…"), complaining
 * about the clock, and describing the past. Those are what we block.
 * Everything else keeps its previous behaviour, so recall is preserved.
 *
 * Order matters: denial beats a bare request verb, because "我没让你来找我"
 * contains "找我" and would otherwise pass the request test.
 */
function resolveArrangementIntent(text) {
  const normalized = typeof text === "string" ? text : "";
  if (!normalized) return { ok: false, reason: "empty" };

  for (const pattern of DENIAL_PATTERNS) {
    if (pattern.test(normalized)) return { ok: false, reason: "denied" };
  }

  const requested = REQUEST_PATTERNS.some((pattern) => pattern.test(normalized));
  if (requested) return { ok: true };

  for (const pattern of RETROSPECTIVE_PATTERNS) {
    if (pattern.test(normalized)) return { ok: false, reason: "retrospective" };
  }

  for (const pattern of CLOCK_ANNOUNCEMENT_PATTERNS) {
    if (pattern.test(normalized)) return { ok: false, reason: "clock_announcement" };
  }

  return { ok: true };
}

function extractExplicitCheckpoint(text, { now = new Date(), quietHours = DEFAULT_QUIET_HOURS, requireIntent = true } = {}) {
  const normalized = typeof text === "string" ? text.trim() : "";
  if (!normalized) return null;

  // Parse the requested clause, not a clock in an earlier retrospective clause.
  const clauses = normalized.split(/[，。！？,!?；;\n]/);
  const requested = clauses.find(part => REQUEST_PATTERNS.some(pattern => pattern.test(part))
    && /点|时|分钟|[:：]/.test(part));
  const timeText = requested && clauses.some(part => part !== requested &&
    (RETROSPECTIVE_PATTERNS.some(pattern => pattern.test(part)) || CLOCK_ANNOUNCEMENT_PATTERNS.some(pattern => pattern.test(part))))
    ? requested : normalized;
  if (requireIntent) {
    const intent = resolveArrangementIntent(normalized);
    if (!intent.ok) return null;
  }

  let dueAt = null;
  let matchedText = "";
  let explicitClockTime = false;

  // Absolute clock times are parsed first: "8点30分后提醒我" mentions a real time
  // and would otherwise be misread as "30 minutes from now" by the relative rule.
  const absolute = parseAbsoluteClockTime(timeText, now);
  if (absolute) {
    dueAt = absolute.dueAt;
    matchedText = absolute.matchedText;
    explicitClockTime = true;
  }

  if (!dueAt) {
    const relative = parseRelativeOffset(timeText, now);
    if (relative) {
      dueAt = relative.dueAt;
      matchedText = relative.matchedText;
    }
  }

  if (!dueAt) return null;
  const taskText = normalizeTaskText(normalized.replace(matchedText, " "));
  const title = taskText ? truncate(taskText, 36) : "按约定时间跟进";
  const canonicalTaskId = `conversation:${normalizeCanonicalTitle(taskText || "follow-up")}`;

  // A bare 1–11 o'clock is not permission to wake someone in quiet hours.
  const exemptQuietHours = !absolute?.ambiguous;
  const insideQuietHours = isWithinQuietHours(dueAt, LOCAL_TIME_ZONE, quietHours);
  const announcement = `好，我记下了，${formatDueTime(dueAt, now)}我来找你。`;

  return {
    canonicalTaskId,
    title,
    source: "conversation",
    dueAt: dueAt.toISOString(),
    timezone: LOCAL_TIME_ZONE,
    exemptQuietHours,
    ambiguousClock: Boolean(absolute?.ambiguous),
    explicitClockTime,
    prompt: `用户之前约定在这个时间跟进“${title}”。请结合最近对话自然地询问进展。`,
    announcement: insideQuietHours && !exemptQuietHours
      ? "时间落在静默时段，请确认是上午还是下午。未确认前不在静默时段打扰。"
      : insideQuietHours
      ? `${announcement}（这条落在你的静默时段里，是你自己定的，我照发，不会跳过。）`
      : announcement,
  };
}

function parseRelativeOffset(text, now) {
  const match = text.match(new RegExp(
    `(?:再|过|等)?\\s*([0-9]+(?:\\.[0-9]+)?|[零一二两三四五六七八九十半]+)\\s*(?:个)?\\s*(分钟|分|小时|钟头|刻钟)\\s*(?:后|以后|之后)`
  ));
  if (!match) return null;

  const amount = parseChineseNumber(match[1]);
  const unitMinutes = RELATIVE_UNIT_MINUTES[match[2]];
  if (amount === null || amount <= 0 || !unitMinutes) return null;

  const minutes = amount * unitMinutes;
  // A week is the practical horizon; beyond that a "reminder" is a calendar
  // entry and belongs in a different feature.
  if (minutes > 7 * 24 * 60) return null;

  return {
    dueAt: new Date(now.getTime() + minutes * 60_000),
    matchedText: match[0],
  };
}

function parseAbsoluteClockTime(text, now) {
  let hour = null;
  let clockIndex = 0;
  let minute = 0;
  let matchedText = "";

  const colonForm = text.match(/(\d{1,2})\s*[:：]\s*(\d{1,2})/);
  if (colonForm) {
    clockIndex = colonForm.index;
    hour = Number(colonForm[1]);
    minute = Number(colonForm[2]);
    matchedText = colonForm[0];
  } else {
    const pointForm = text.match(new RegExp(
      `([0-9]{1,2}|[零一二两三四五六七八九十]{1,3})\\s*(?:点|时)\\s*(半|一刻|三刻|[0-9]{1,2}|[零一二两三四五六七八九十]{1,3})?`
    ));
    if (pointForm) {
      clockIndex = pointForm.index;
      hour = parseChineseNumber(pointForm[1]);
      const tail = pointForm[2];
      if (tail === "半") minute = 30;
      else if (tail === "一刻") minute = 15;
      else if (tail === "三刻") minute = 45;
      else if (tail) {
        const parsedTail = parseChineseNumber(tail);
        minute = parsedTail === null ? 0 : parsedTail;
      }
      matchedText = pointForm[0];
    }
  }

  if (hour === null || !Number.isFinite(hour) || hour < 0 || hour > 23) return null;
  if (!Number.isFinite(minute) || minute < 0 || minute > 59) return null;

  // Date and day part are independent: 明天下午三点 means tomorrow at 15:00.
  const prefix = text.slice(0, clockIndex);
  const day = prefix.match(/大后天|后天|明天|明早|明晚|今天|今晚|今早|今儿/g)?.at(-1) || "";
  const part = prefix.split(/[，。！？,!?；;\n]/).at(-1).match(DAY_PART)?.[0] || "";
  const days = /明/.test(day) ? 1 : day === "大后天" ? 3 : day === "后天" ? 2 : 0;
  if (/下午|晚上|今晚|明晚|傍晚|夜里/.test(part) && hour < 12) hour += 12;
  if (part === "中午" && hour < 11) hour += 12;
  // “明晚十二点” is the end of tomorrow, “明天凌晨十二点” its start.
  if (hour === 12 && /今晚|明晚|晚上|夜里/.test(part)) hour = 24;
  if (hour === 12 && /凌晨|半夜/.test(part)) hour = 0;

  // Use the Shanghai calendar even on a UTC host. Shift for calendar arithmetic
  // only; stored instants are always UTC. Leading zeroes denote a 24-hour time.
  const local = new Date(now.getTime() + SHANGHAI_OFFSET_MS);
  local.setUTCHours(hour, minute, 0, 0);
  local.setUTCDate(local.getUTCDate() + days);
  const ambiguous = !part && hour > 0 && hour < 12 && !/^0[0-9]/.test(matchedText);
  const dueAt = new Date(local.getTime() - SHANGHAI_OFFSET_MS);
  if (!days && dueAt <= now) {
    const afternoon = dueAt.getTime() + 12 * 60 * 60_000;
    dueAt.setTime(ambiguous && afternoon > now ? afternoon : dueAt.getTime() + 24 * 60 * 60_000);
  }
  return { dueAt, matchedText, ambiguous };
}

/** Parses Arabic or Chinese numerals, including 半 / 十 / 二十一 style forms. */
function parseChineseNumber(value) {
  const normalized = String(value === undefined || value === null ? "" : value).trim();
  if (!normalized) return null;
  if (/^[0-9]+$/.test(normalized)) return Number.parseInt(normalized, 10);
  if (normalized === "半") return 0.5;
  if (normalized === "十") return 10;

  const teens = normalized.match(/^十([零一二两三四五六七八九])$/);
  if (teens) return 10 + CHINESE_DIGITS[teens[1]];

  const tens = normalized.match(/^([一二两三四五六七八九])十([零一二两三四五六七八九])?$/);
  if (tens) return CHINESE_DIGITS[tens[1]] * 10 + (tens[2] ? CHINESE_DIGITS[tens[2]] : 0);

  const single = normalized.match(/^([零一二两三四五六七八九])$/);
  if (single) return CHINESE_DIGITS[single[1]];

  return null;
}

function normalizeTaskText(value) {
  return String(value || "")
    .replace(/^(那|那么|好|好的|可以|请|你)?\s*(到时候)?\s*(提醒我|叫我|喊我|查我|来找我|问我|监督我|催我|通知我)?/g, "")
    .replace(/[，。！？,.!?]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function normalizeCanonicalTitle(value) {
  const normalized = String(value || "").toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, "").slice(0, 48);
  return normalized || "follow-up";
}

function formatDueTime(dueAt, now) {
  const date = new Date(dueAt.getTime() + SHANGHAI_OFFSET_MS);
  const today = new Date(now.getTime() + SHANGHAI_OFFSET_MS);
  const day = value => value.toISOString().slice(0, 10);
  const tomorrow = new Date(today.getTime() + 86400000);
  const label = day(date) === day(today) ? "今天" : day(date) === day(tomorrow) ? "明天"
    : (date.getUTCMonth() + 1) + "月" + date.getUTCDate() + "日";
  return label + date.toISOString().slice(11, 16);
}

function truncate(value, length) {
  return value.length > length ? `${value.slice(0, length - 1)}…` : value;
}

module.exports = {
  extractExplicitCheckpoint,
  formatDueTime,
  normalizeCanonicalTitle,
  parseChineseNumber,
  resolveArrangementIntent,
};
