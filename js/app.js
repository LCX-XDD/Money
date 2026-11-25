// ========== 全局变量 ==========
let savedScrollTop = 0;
let clickBlocker = null;
// 进度条定时器容器（对象引用，确保动画函数能正确修改状态）
const progressTimerObj = { value: null };
const miniProgressTimerObj = { value: null };
let isLoading = false;
let isRefreshing = false; // 刷新全流程锁，动画未完成前禁止重复点击

let currentYear = new Date().getFullYear();
let currentMonth = new Date().getMonth();
let recordDates = new Set();
let selectedDate = '';
let allBillList = [];
let currentCycleTotalWage = 0; // 本期悬赏金总额（真实计算值，供进度环/金币雨复用，避免读滚动中的文本）
let bodyScrollLockCount = 0; // 滚动锁计数，嵌套弹窗累加，归0才恢复滚动
let isEditMode = false; // 标记是否处于编辑模式

const LC_APP_ID = "PkkbpTxYiRWgHbA8h0noWSwh-gzGzoHsz";
const LC_APP_KEY = "suQbFb5BnNKjjSIEPlxfr7BW";
const LC_SERVER = "https://pkkbptxy.lc-cn-n1-shared.com";
const BASE_SALARY = 2900;        // 转正后月薪
const TRIAL_SALARY = 2700;       // 试用期月薪（2026-03 ~ 2026-05）
const TRIAL_END_DATE = '2026-05-31'; // 试用期最后一天，6 月 1 日起按转正月薪

// ========== 通用工具函数 ==========

// 时薪计算：BASE_SALARY 月薪 2900，按每月标准工时折算
function getBaseWageByDate(dateStr) {
  const monthTotalHours = 208; // 月度标准计薪工时，可按需修改
  // 工资表口径：2026-03-01 ~ 2026-05-31 为试用期（2700/208 ≈ 12.9808），6 月起转正 2900/208 ≈ 13.9423
  const base = (String(dateStr || '').slice(0, 10) <= TRIAL_END_DATE) ? TRIAL_SALARY : BASE_SALARY;
  return base / monthTotalHours;
}

// 时间字符串 → 分钟数（HH:MM），空值返回 null
function hhmmToMin(v) {
  if (!v) return null;
  const parts = String(v).split(':');
  const h = Number(parts[0]);
  const m = Number(parts[1] || 0);
  if (isNaN(h) || isNaN(m)) return null;
  return h * 60 + m;
}

// 统一工时算法：工作时段总长 − 饭点与实际工作时段重叠的部分
// 拼班的中场休息里吃饭不再重复扣（以前会把 8 小时算成 7 小时）
function calcRecordHours(rec) {
  if (!rec) return 0;
  const get = (k) => (typeof rec.get === 'function' ? (rec.get(k) || '') : (rec[k] || ''));
  if (get('shift') === '休息') return 0;
  const segs = [];
  const push = (s, e) => {
    const a = hhmmToMin(s);
    const b = hhmmToMin(e);
    if (a !== null && b !== null && b > a) segs.push([a, b]);
  };
  push(get('shiftStart'), get('shiftEnd'));
  if (get('shift') === '拼班') push(get('shiftStart2'), get('shiftEnd2'));
  let worked = 0;
  segs.forEach(([a, b]) => { worked += b - a; });
  let meal = 0;
  const ms = hhmmToMin(get('mealStart'));
  if (ms !== null) {
    const meRaw = hhmmToMin(get('mealEnd'));
    const me = meRaw === null ? ms + 60 : meRaw; // 只填开始默认扣 1 小时
    if (me > ms) {
      segs.forEach(([a, b]) => { meal += Math.max(0, Math.min(b, me) - Math.max(a, ms)); });
    }
  }
  return Math.max(0, (worked - meal) / 60);
}

// 单日基本工资：始终由「工时 × 当前时薪」推导，工时与金额永远对得上
function calcRecordBaseMoney(rec) {
  const dateStr = (typeof rec.get === 'function' ? rec.get('date') : rec.date) || formatDate(new Date());
  // 保留 6 位精度：只在最终展示取整，避免每天先取整、周期合计偏几分钱
  return Math.round(calcRecordHours(rec) * getBaseWageByDate(dateStr) * 1e6) / 1e6;
}


function safeNum(val, fallback = 0) {
  const num = Number(val);
  return isNaN(num) ? fallback : num;
}

// HTML 转义，避免备注里的 & < > " ' 破坏 DOM 或注入脚本
function escapeHtml(str) {
  return String(str === null || str === undefined ? '' : str).replace(/[&<>"']/g, ch => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;'
  }[ch]));
}

// 单日工资保留3位小数（四舍五入，用于计算与存储，保证累加精度）
function round3(num) {
  return Math.round((safeNum(num) + Number.EPSILON) * 1000) / 1000;
}

// 总工资四舍五入到2位小数（最终显示用，和工资表单元格的显示值一致）
function round2(num) {
  return Math.round((safeNum(num) + Number.EPSILON) * 100) / 100;
}

function formatDate(date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function getCycleRange(now = new Date()) {
  let cycleStart, cycleEnd;
  if (now.getDate() >= 26) {
    cycleStart = new Date(now.getFullYear(), now.getMonth(), 26);
    cycleEnd = new Date(now.getFullYear(), now.getMonth() + 1, 25);
  } else {
    cycleStart = new Date(now.getFullYear(), now.getMonth() - 1, 26);
    cycleEnd = new Date(now.getFullYear(), now.getMonth(), 25);
  }
  return { cycleStart, cycleEnd };
}

// 涨水动画时长（毫秒）：水涨得慢一点更像真的漫上来，太短会显得只是整体平移
const PROGRESS_DURATION = 1200;
// 刷新时归零用的时长，短一些，避免刷新的等待感太重
const PROGRESS_RESET_DURATION = 360;

function calcWagePercent(totalWage) {
  return Math.max(0, Math.round(safeNum(totalWage) / BASE_SALARY * 100));
}

// ===== 环形进度条（对应 CSS 里 stroke-dasharray: 282.743，半径 45 的周长）=====
const RING_CIRC = 282.743;

function setRingProgress(el, percent) {
  if (!el) return;
  const bar = el.querySelector('.t-ring-bar');
  if (!bar) return;
  const p = Math.max(0, Math.min(100, safeNum(percent)));
  bar.style.strokeDashoffset = (RING_CIRC * (1 - p / 100)).toFixed(2);
}

// 从环上反读当前百分比：动画被打断时能接着涨，不会跳回 0
function getRingProgress(el) {
  if (!el) return 0;
  const bar = el.querySelector('.t-ring-bar');
  if (!bar) return 0;
  const off = parseFloat(bar.style.strokeDashoffset);
  if (!isFinite(off)) return 0;
  return Math.max(0, Math.min(100, (1 - off / RING_CIRC) * 100));
}

function runProgressAnim(circleEl, textEl, cssVar, targetPercent, timerRef, min = 0, max = Infinity, onFinish = null, duration = PROGRESS_DURATION) {
  if (!circleEl || !textEl) {
    onFinish?.();
    return;
  }

  // 取消上一个未完成的动画，以及它挂着的兜底定时器（否则旧目标会在 550ms 时把新值覆盖掉）
  if (timerRef.value) {
    cancelAnimationFrame(timerRef.value);
    timerRef.value = null;
  }
  if (timerRef.timeout) {
    clearTimeout(timerRef.timeout);
    timerRef.timeout = null;
  }

  // 原始目标值（可能 >100，用于判定“超标”），显示用的值再做范围限制
  const rawTarget = safeNum(targetPercent);
  targetPercent = Math.max(min, Math.min(max, rawTarget));
  // 从环上当前进度接着涨，动画被打断也不会跳回 0
  const startVal = Math.max(min, Math.min(max, getRingProgress(circleEl)));

  // 先落到起始角度，避免第一帧跳变
  setRingProgress(circleEl, startVal);
  if (cssVar === '--progress') {
    circleEl.dataset.progress = rawTarget > 100 ? 'over' : 'normal';
  }

  const startTime = performance.now();

  // 水位和数字一起逐帧推进：水层高度与计数完全同步，不再依赖 CSS transition
  function animateFrame(now) {
    const elapsed = now - startTime;
    const progress = Math.min(elapsed / duration, 1);
    // 正弦缓动：起步轻、中间匀速、收尾缓，比纯缓出更像水慢慢漫上来
    const eased = -(Math.cos(Math.PI * progress) - 1) / 2;
    const floatVal = startVal + (targetPercent - startVal) * eased;
    setRingProgress(circleEl, floatVal);
    // 当前实时百分比
    textEl.textContent = `${Math.round(floatVal)}%`;

    if (progress < 1) {
      timerRef.value = requestAnimationFrame(animateFrame);
    } else {
      timerRef.value = null;
      if (timerRef.timeout) {
        clearTimeout(timerRef.timeout);
        timerRef.timeout = null;
      }
      onFinish?.();
    }
  }

  timerRef.value = requestAnimationFrame(animateFrame);

  // 超时兜底：动画正常结束时会清掉，不会回头覆盖下一次动画
  timerRef.timeout = setTimeout(() => {
    timerRef.timeout = null;
    if (timerRef.value) {
      cancelAnimationFrame(timerRef.value);
      timerRef.value = null;
    }
    // 兜底时环也要落到终值，否则会出现“数字到头、环没满”的错位
    setRingProgress(circleEl, targetPercent);
    textEl.textContent = `${targetPercent}%`;
    if (cssVar === '--progress') {
      circleEl.dataset.progress = rawTarget > 100 ? 'over' : 'normal';
    }
    onFinish?.();
  }, duration + 50);
}


function animateProgress(targetPercent, duration = PROGRESS_DURATION) {
  return new Promise(resolve => {
    const circle = document.getElementById('bottom-progress');
    const text = document.getElementById('progress-text');
    
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      resolve();
    };

    runProgressAnim(circle, text, '--progress', targetPercent, progressTimerObj, 0, Infinity, finish, duration);

    // 第二层终极兜底：动画时长之后仍没结束就强制完成，万无一失
    setTimeout(finish, duration + 400);
  });
}

function animateMiniProgress(targetPercent, duration = PROGRESS_DURATION) {
  return new Promise(resolve => {
    const circle = document.getElementById('top-progress');
    const text = document.getElementById('cycle-progress-text');
    
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      resolve();
    };

    runProgressAnim(circle, text, '--mini-progress', targetPercent, miniProgressTimerObj, 0, 100, finish, duration);

    // 第二层终极兜底
    setTimeout(finish, duration + 400);
  });
}

// ========== 水面物理：重力方向驱动水面 ==========
// 水面是一条水平直线，倾角来自“重力方向”：
//   手机 / 平板 → 陀螺仪（左右侧倾 gamma），进页面就自动开
//   电脑        → 鼠标位置（鼠标在哪，哪边就是“下”）
// 每个球各记一套弹簧状态：鼠标模式下两个球离鼠标的位置不同，倾斜角也各自不同。
const waterLayers = [];
let waterRafId = null;
let lastWaterTs = 0;

const TILT_MAX = 34;          // 陀螺仪模式下的最大水面倾角（度）
const TILT_GAIN = 0.95;       // 陀螺仪灵敏度，1 表示完全跟随
const MOUSE_TILT_MAX = 52;    // 鼠标模式下的最大倾角，鼠标当重力源可以夸张一点
const TILT_STIFFNESS = 24;    // 弹簧刚度：越大跟手越紧
const TILT_DAMPING = 6.2;     // 阻尼：越小回摆越多，越大越黏

// 水层是球的 300%（球 100px → 水层 300px），旋转轴在水层中心、也就是水面以下 150px。
// 绕这么远的轴旋转会把水位整体抬起来，所以按 -150*(1-cosθ) 做位移补偿（体积不变，只改倾角）。
const WATER_PIVOT_DEPTH = 150;

const USE_GYRO = (window.matchMedia && window.matchMedia('(pointer: coarse)').matches)
  || (navigator.maxTouchPoints > 0 && 'ontouchstart' in window);

let gyroTilt = 0;       // 陀螺仪算出的目标倾角（所有球共用）
let gyroStarted = false;

const pointerState = { x: 0, y: 0, has: false };

function initWaterLayers() {
  waterLayers.length = 0;
  document.querySelectorAll('.progress-circle').forEach(circle => {
    const el = circle.querySelector('.wave-layer');
    if (!el) return;
    waterLayers.push({
      el,
      circle,                 // 鼠标模式要用球心坐标算重力方向
      seed: Math.random() * 10,
      angle: 0,               // 当前渲染倾角
      vel: 0,                 // 角速度
      target: 0
    });
  });
  // 进度条已换成环形（没有水层），没有水面就没有重力可言，直接不启动感应，也避免无意义的陀螺仪授权
  if (!waterLayers.length) return;
  startWaterLoop();
  if (USE_GYRO) initGyro();
  else initPointerGravity();
}

function startWaterLoop() {
  if (waterRafId !== null || !waterLayers.length) return;
  lastWaterTs = performance.now();
  waterRafId = requestAnimationFrame(waterTick);
}

function stopWaterLoop() {
  if (waterRafId !== null) {
    cancelAnimationFrame(waterRafId);
    waterRafId = null;
  }
}

function waterTick(now) {
  // 帧间隔超过 60ms（切后台/掉帧）就按 60ms 算，避免水面跳一大下
  const dt = Math.min(now - lastWaterTs, 60) / 1000;
  lastWaterTs = now;

  // 电脑模式：每一帧都按鼠标当前位置重算两个球的重力方向
  if (!USE_GYRO) updatePointerGravity();

  const t = now / 1000;
  for (const w of waterLayers) {
    // 弹簧-阻尼：欠阻尼（阻尼比 ~0.63），方向一变就先冲过头再荡回来，像水
    w.vel += ((w.target - w.angle) * TILT_STIFFNESS - w.vel * TILT_DAMPING) * dt;
    w.angle += w.vel * dt;
    if (Math.abs(w.target - w.angle) < 0.02 && Math.abs(w.vel) < 0.05) {
      w.angle = w.target;
      w.vel = 0;
    }

    const rad = w.angle * Math.PI / 180;
    // 抵消绕远处轴心旋转带来的水位抬升
    const levelFix = -WATER_PIVOT_DEPTH * (1 - Math.cos(rad));
    // 水位轻微起伏，像被晃一下之后的余波
    const bob = Math.sin(t * 1.7 + w.seed) * 1.4;

    w.el.style.transform =
      `translate3d(0, ${(bob + levelFix).toFixed(2)}px, 0) rotate(${w.angle.toFixed(2)}deg)`;
  }

  waterRafId = requestAnimationFrame(waterTick);
}

// ========== 电脑：鼠标位置就是“下” ==========
function initPointerGravity() {
  window.addEventListener('pointermove', e => {
    pointerState.x = e.clientX;
    pointerState.y = e.clientY;
    pointerState.has = true;
  }, { passive: true });
}

// 重力方向 = 球心 → 鼠标；水面垂直于重力，所以
// 水面倾角 θ = atan2(-gx, gy)（屏幕坐标 y 向下为正）
//   鼠标在球正下方 → θ = 0（水面水平，水在下面）
//   鼠标在球右侧   → θ 为负（水往右边堆）
function updatePointerGravity() {
  if (!pointerState.has) return;
  for (const w of waterLayers) {
    const rect = w.circle.getBoundingClientRect();
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;
    const gx = pointerState.x - cx;
    const gy = pointerState.y - cy;
    const dist = Math.sqrt(gx * gx + gy * gy);
    // 鼠标几乎压在球心时方向没有意义，保持水平，避免来回乱抖
    const deg = dist < 10 ? 0 : Math.atan2(-gx, gy) * 180 / Math.PI;
    w.target = Math.max(-MOUSE_TILT_MAX, Math.min(MOUSE_TILT_MAX, deg));
  }
}

// 把 deviceorientation 的 beta/gamma 按当前屏幕方向换算成“屏幕上左右倾斜”的角度
// 取负号是因为水面要被重力拉住：手机往哪边倾，水面就朝相反方向倒（倾斜量随重力方向保持水平）
function onDeviceOrientation(e) {
  let roll = 0;
  const hasGamma = typeof e.gamma === 'number' && !Number.isNaN(e.gamma);
  const hasBeta = typeof e.beta === 'number' && !Number.isNaN(e.beta);
  // 没装陀螺仪的设备会派发三项全 null 的空事件，不能拿它把倾角归零
  if (!hasGamma && !hasBeta) return;

  const screenAngle = (screen.orientation && typeof screen.orientation.angle === 'number')
    ? screen.orientation.angle
    : (typeof window.orientation === 'number' ? window.orientation : 0);

  if (screenAngle === 90 || screenAngle === -270) {
    roll = hasBeta ? -e.beta : 0;          // 横屏（Home 键在右）
  } else if (screenAngle === -90 || screenAngle === 270) {
    roll = hasBeta ? e.beta : 0;           // 横屏（Home 键在左）
  } else if (Math.abs(screenAngle) === 180) {
    roll = hasGamma ? -e.gamma : 0;        // 倒置竖屏
  } else {
    roll = hasGamma ? e.gamma : 0;         // 正常竖屏：左右侧倾就是 gamma
  }

  gyroTilt = Math.max(-TILT_MAX, Math.min(TILT_MAX, -roll * TILT_GAIN));
  // 事件驱动：一来数据就把每个球的目标倾角更新掉（不必等下一帧去读）
  for (const w of waterLayers) w.target = gyroTilt;
}

// 手机/平板：进页面就自动开，不需要按钮
function initGyro() {
  if (!('DeviceOrientationEvent' in window)) return;
  const DOE = window.DeviceOrientationEvent;

  if (typeof DOE.requestPermission === 'function') {
    // iOS 13+ 规定只能在用户手势里申请权限，所以在页面上的第一次触摸结束 / 点击时静默申请一次，
    // 之后不再打扰；用户允许后水面立刻跟着手机倾。（授权失败也静默，不弹提示）
    const ask = () => {
      document.removeEventListener('touchend', ask);
      document.removeEventListener('click', ask);
      DOE.requestPermission().then(state => {
        if (state === 'granted') startGyroListener();
      }).catch(() => {});
    };
    document.addEventListener('touchend', ask, { passive: true });
    document.addEventListener('click', ask);
  } else {
    // 安卓等浏览器不需要授权，直接开始监听
    startGyroListener();
  }
}

function startGyroListener() {
  if (gyroStarted) return;
  window.addEventListener('deviceorientation', onDeviceOrientation);
  gyroStarted = true;
}

// 页面切到后台暂停波纹循环，回来再继续（省电）
document.addEventListener('visibilitychange', () => {
  if (document.hidden) stopWaterLoop();
  else startWaterLoop();
});

function calculateCycleProgress() {
  const { cycleStart, cycleEnd } = getCycleRange();
  const totalMs = cycleEnd - cycleStart;
  const passedMs = Date.now() - cycleStart.getTime();
  return Math.min(Math.round((passedMs / totalMs) * 100), 100);
}

// ========== 金币雨背景 ==========
// 只用各平台都稳定支持的 emoji：🪙（Unicode 13）在部分 Windows 上缺字形，会渲染成空心方框，故不用
const MONEY_EMOJIS = ['💰', '💵', '💴', '💶', '💷', '💸', '💲'];
let moneyRainTimer = null;

// ========== 工资数字滚动动画 ==========
let wageAnimId = null;
function animateWageNumber(target, duration = 1400) {
  const el = document.getElementById('total-wage-num');
  if (!el) return;
  if (wageAnimId) cancelAnimationFrame(wageAnimId);
  // 从目标值 55%~90% 之间随机起始，不是从 0 开始
  const startValue = target * (0.55 + Math.random() * 0.35);
  const start = performance.now();
  const tick = (now) => {
    const t = Math.min(1, (now - start) / duration);
    const eased = 1 - Math.pow(1 - t, 3);
    const val = startValue + (target - startValue) * eased;
    el.textContent = val.toFixed(2);
    if (t < 1) {
      wageAnimId = requestAnimationFrame(tick);
    } else {
      el.textContent = target.toFixed(2);
      wageAnimId = null;
    }
  };
  wageAnimId = requestAnimationFrame(tick);
}

function updateMoneyRain(totalWage) {
  const backLayer = document.getElementById('money-rain-back');
  const frontLayer = document.getElementById('money-rain-front');
  if (!backLayer || !frontLayer) return;
  // 数量随悬赏金额增长，但上限压低：原来桌面 34 / 手机 16 颗 emoji 同时下落，
  // 每颗再挂 filter 投影，叠加页面 20+ 个毛玻璃卡片（每帧都要重新采样背景）就是主要的掉帧源。
  // 现在桌面 18 / 手机 11，配合下面的「滚动暂停」，肉眼看到的下落层次基本不变。
  const compact = (window.innerWidth || 390) < 768;
  const cap = compact ? 11 : 18;
  const total = Math.max(8, Math.min(cap, Math.round(safeNum(totalWage) / 200) + 6));
  if (backLayer.dataset.count === String(total) && frontLayer.dataset.count === String(total)) return;
  backLayer.dataset.count = String(total);
  frontLayer.dataset.count = String(total);
  backLayer.innerHTML = '';
  frontLayer.innerHTML = '';

  // 动态计算卡片顶部位置和水平范围（比卡片略窄一点）
  const card = document.querySelector('.progress-window');
  let landLeftPct = 25, landRightPct = 75, landY = 26;
  if (card) {
    const r = card.getBoundingClientRect();
    const w = window.innerWidth || 1;
    const h = window.innerHeight || 1;
    // 水平范围：卡片左右各向内缩 8%
    landLeftPct = (r.left / w * 100) + 2;
    landRightPct = (r.right / w * 100) - 2;
    // 垂直位置：卡片顶部（vh）
    landY = (r.top / h * 100);
  }

  // 80% 在卡片后面，20% 在卡片前面飘过
  const backCount = Math.floor(total * 0.8);
  const frontCount = total - backCount;

  function makeDrop(isFront) {
    const el = document.createElement('span');
    const leftPct = Math.random() * 100;
    el.className = 'money-drop';
    el.textContent = MONEY_EMOJIS[Math.floor(Math.random() * MONEY_EMOJIS.length)];
    el.style.left = leftPct + '%';
    const fontSize = Math.round(18 + Math.random() * 22);
    el.style.fontSize = fontSize + 'px';
    // 把自身高度告诉 CSS，落地时用它补偿字号差，保证所有金币停在同一条底线上
    el.style.setProperty('--coin-h', fontSize + 'px');
    // 透明度交给动画里的 var(--drop-opacity) 控制：开头淡入、落到底部后淡出；
    // 前层金币要浮在内容之上，所以压得更淡一点，不抢卡片
    const base = isFront ? 0.34 : 0.45;
    el.style.setProperty('--drop-opacity', (base + Math.random() * 0.18).toFixed(2));
    const dur = 6 + Math.random() * 9;
    el.style.animationDuration = dur + 's';
    el.style.animationDelay = (-Math.random() * dur) + 's';
    return el;
  }
  for (let i = 0; i < backCount; i++) backLayer.appendChild(makeDrop(false));
  for (let i = 0; i < frontCount; i++) frontLayer.appendChild(makeDrop(true));

  // 落地基准对齐：金币高度随字号变化（emoji 行高约 1.25 倍字号），
  // 先把真实高度读出来、再写回 --coin-h，让每颗金币的底边落在同一条线上
  const allDrops = [...backLayer.children, ...frontLayer.children];
  const dropHeights = allDrops.map((el) => el.offsetHeight);
  allDrops.forEach((el, i) => el.style.setProperty('--coin-h', dropHeights[i] + 'px'));

  // 鼠标点击时在点击位置撒一片爱心（10-15个），从点击点向四周散开再落到底部停住
  if (!window._moneyClickBound) {
    window._moneyClickBound = true;
    document.addEventListener('click', function (e) {
      // 卡片（点它会开抽屉）、主题按钮、回到顶部都不撒爱心，避免每次点击都新建十几个动画元素
      if (e.target.closest('button, input, select, textarea, a, .modal-overlay, .drawer-overlay, #total-wage-box, .t-backtop, #theme-switcher, .progress-window')) return;
      // 爱心仍然放到后层（在卡片之下），外观和原来完全一致
      const sp = document.getElementById('money-rain-back');
      if (!sp) return;
      // 连点保护：0.7 秒内只撒一次，狂点也不会堆出几十个动画元素
      const now = Date.now();
      if (now - (window._lastHeartAt || 0) < 700) return;
      window._lastHeartAt = now;
      // 点击生成一片爱心（手机 4-7 个 / 电脑 6-9 个），分散开
      const hearts = ['❤️', '💖', '💕', '💗', '💘', '💝'];
      const count = (window.innerWidth < 768 ? 4 : 6) + Math.floor(Math.random() * 4);
      for (let i = 0; i < count; i++) {
        const el = document.createElement('span');
        el.className = 'money-drop heart-drop';
        el.textContent = hearts[Math.floor(Math.random() * hearts.length)];
        const angle = (Math.PI * 2 * i) / count + Math.random() * 0.5;
        const radius = 40 + Math.random() * 80;
        const offsetX = Math.cos(angle) * radius;
        const offsetY = Math.sin(angle) * radius;
        el.style.left = (e.clientX + offsetX - 10) + 'px';
        el.style.top = (e.clientY + offsetY - 10) + 'px';
        el.style.fontSize = (16 + Math.random() * 14) + 'px';
        el.style.opacity = '0.8';
        el.style.animation = 'none';
        sp.appendChild(el);
        const startY = e.clientY + offsetY;
        const endY = window.innerHeight - 20;
        const dist = endY - startY;
        el.animate([
          { transform: 'translateY(0) rotate(0deg) scale(1)', opacity: 0.8 },
          { transform: 'translateY(' + dist + 'px) rotate(20deg) scale(0.9)', opacity: 0.7, offset: 0.8 },
          { transform: 'translateY(' + dist + 'px) rotate(30deg) scale(0.5)', opacity: 0 }
        ], { duration: 5000 + Math.random() * 4000, easing: 'ease-in', fill: 'forwards' });
        setTimeout(() => el.remove(), 10000);
      }
    });
  }
}

// 卡片鼠标跟随倾斜效果
// 统一合成行内 transform（倾斜 + 按压缩放），否则行内 transform 会盖掉按下反馈
if (!window._cardTiltBound) {
  window._cardTiltBound = true;
  const cards = document.querySelectorAll('.progress-window, .total-wage-box');

  window.applyCardTransform = function (card) {
    if (!card) return;
    const rx = card._tiltRx || 0;
    const ry = card._tiltRy || 0;
    const sc = card._pressScale === undefined ? 1 : card._pressScale;
    card.style.transform = 'perspective(800px) rotateX(' + rx + 'deg) rotateY(' + ry + 'deg) scale(' + sc + ')';
  };

  /* 按下缩放：iOS Safari 不触发 :active，触摸端由这里驱动 */
  window.setCardPressState = function (card, pressed) {
    if (!card) return;
    card._pressScale = pressed ? 0.96 : 1;
    window.applyCardTransform(card);
  };

  cards.forEach(card => {
    card._tiltRx = 0;
    card._tiltRy = 0;
    card._pressScale = 1;
    card.addEventListener('mousemove', function (e) {
      const rect = card.getBoundingClientRect();
      const x = e.clientX - rect.left;
      const y = e.clientY - rect.top;
      const cx = rect.width / 2;
      const cy = rect.height / 2;
      const rotateY = ((x - cx) / cx) * 6;
      const rotateX = -((y - cy) / cy) * 6;
      card._tiltRx = rotateX;
      card._tiltRy = rotateY;
      window.applyCardTransform(card);
    });
    card.addEventListener('mouseleave', function () {
      card._tiltRx = 0;
      card._tiltRy = 0;
      window.applyCardTransform(card);
    });
  });
}

// 切换设备/窗口尺寸变化时，重新散落金币位置
window.addEventListener('resize', () => {
  // 用真实计算值，不读正在滚动的数字文本
  updateMoneyRain(currentCycleTotalWage);
});
window.addEventListener('orientationchange', () => {
  setTimeout(() => {
    updateMoneyRain(currentCycleTotalWage);
  }, 300);
});

function initTopMiniCards() {
  const topCircle = document.getElementById('top-progress');
  const topText = document.getElementById('cycle-progress-text');

  // 这里只负责顶部“抓猪进度”（计薪周期已流过的时间百分比）
  // 底部“悬赏进度”统一由 renderTotalAndStat / 刷新按钮驱动，避免首次加载时读到滚动中的工资文本
  if (topCircle) {
    setRingProgress(topCircle, 0);
    topCircle.dataset.progress = 'normal';
  }
  if (topText) topText.textContent = '0%';

  setTimeout(() => {
    animateMiniProgress(calculateCycleProgress());
  }, 200);
}

// ========== 滚动控制 ==========
function disableBodyScroll() {
  bodyScrollLockCount++;
  // 已经处于锁定状态，直接返回，不重复修改位置和样式
  if (bodyScrollLockCount > 1) return;

  savedScrollTop = window.pageYOffset || document.documentElement.scrollTop;
  document.body.style.position = 'fixed';
  document.body.style.top = `-${savedScrollTop}px`;
  document.body.style.width = '100%';
  
  if (!clickBlocker) {
    clickBlocker = document.createElement('div');
    clickBlocker.style.cssText = `
      position: fixed; top: 0; left: 0; width: 100%; height: 100%;
      z-index: 9998; background: transparent; pointer-events: auto;
    `;
    document.body.appendChild(clickBlocker);
  }
}

function enableBodyScroll() {
  const wasLocked = bodyScrollLockCount > 0;
  bodyScrollLockCount = Math.max(0, bodyScrollLockCount - 1);
  // 还有弹窗未关闭，或本来就没锁过，不恢复滚动
  if (bodyScrollLockCount > 0 || !wasLocked) return;

  document.body.style.position = '';
  document.body.style.top = '';
  document.body.style.width = '';
  window.scrollTo(0, savedScrollTop);
  document.activeElement?.blur?.();
  document.body.offsetHeight;
  
  setTimeout(() => {
    if (clickBlocker?.parentNode) {
      clickBlocker.parentNode.removeChild(clickBlocker);
      clickBlocker = null;
    }
  }, 350);
}

// ========== LeanCloud 初始化 ==========
if (!AV.applicationId) {
  AV.init({ appId: LC_APP_ID, appKey: LC_APP_KEY, serverURL: LC_SERVER });
}
const Bill = AV.Object.extend('Bill');

// ========== Toast 提示 ==========
function showToast(text, type = "normal", duration = 2200) {
  const toast = document.getElementById('toast');
  if (!toast) return;
  // 顶部 TDesign Alert 同样居中贴顶，这里把 toast 按 Alert 的实际高度顺次下移，避免两层提示重叠
  const stack = document.getElementById('alert-stack');
  const stackH = stack && stack.children.length ? stack.getBoundingClientRect().height : 0;
  toast.style.top = `${20 + (stackH ? stackH + 8 : 0)}px`;
  toast.innerText = text;
  toast.className = "toast";
  if (type === "success") toast.classList.add("success");
  if (type === "error") toast.classList.add("error");
  toast.classList.add('show');
  setTimeout(() => toast.classList.remove('show'), duration);
}

// ========== TDesign Alert 顶部警告提示 ==========
const ALERT_ICONS = {
  info: '<svg viewBox="0 0 24 24" fill="currentColor" class="alert-icon"><path d="M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20zm1 15h-2v-6h2v6zm0-8h-2V7h2v2z"/></svg>',
  success: '<svg viewBox="0 0 24 24" fill="currentColor" class="alert-icon"><path d="M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20zm-1.2 14.5-3.2-3.2 1.4-1.4 1.8 1.8 4.6-4.6 1.4 1.4-6 6z"/></svg>',
  warning: '<svg viewBox="0 0 24 24" fill="currentColor" class="alert-icon"><path d="M12 2 1 21h22L12 2zm-1 14h2v2h-2v-2zm0-6h2v4h-2v-4z"/></svg>',
  error: '<svg viewBox="0 0 24 24" fill="currentColor" class="alert-icon"><path d="M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20zm3.5 14.1L14.1 17.5 12 15.4l-2.1 2.1-1.4-1.4 2.1-2.1-2.1-2.1 1.4-1.4 2.1 2.1 2.1-2.1 1.4 1.4-2.1 2.1 2.1 2.1z"/></svg>'
};

function getAlertStack() {
  let stack = document.getElementById('alert-stack');
  if (!stack) {
    stack = document.createElement('div');
    stack.id = 'alert-stack';
    stack.className = 'alert-stack';
    document.body.appendChild(stack);
  }
  return stack;
}

// theme: info / success / warning / error；description 有值时显示二级描述
function showAlert(opts) {
  const { theme = 'info', title = '', description = '', duration = null, closable = true } = opts;
  const stack = getAlertStack();
  const el = document.createElement('div');
  el.className = `t-alert ${theme}`;
  const descHtml = description ? `<div class="alert-desc">${escapeHtml(description)}</div>` : '';
  const closeHtml = closable ? '<button class="alert-close" type="button" aria-label="关闭">×</button>' : '';
  el.innerHTML = `
    ${ALERT_ICONS[theme] || ALERT_ICONS.info}
    <div class="alert-main">
      <div class="alert-title">${escapeHtml(title)}</div>
      ${descHtml}
    </div>
    ${closeHtml}
  `;
  stack.appendChild(el);

  const remove = () => {
    if (!el.isConnected) return;
    el.style.transition = 'opacity 0.2s ease, transform 0.2s ease';
    el.style.opacity = '0';
    el.style.transform = 'translateY(-6px)';
    setTimeout(() => el.remove(), 200);
  };

  el.querySelector('.alert-close')?.addEventListener('click', remove);

  // 自动消失：成功/信息 2600ms；警告/错误 5000ms（有描述停留更久）
  const auto = duration ?? (theme === 'success' || theme === 'info' ? 2600 : (description ? 5200 : 3600));
  setTimeout(remove, auto);
  return el;
}

// ========== 写入进度弹窗（保存时逐库汇报，避免“点了保存没反应”的错觉） ==========
let saveProgressTimer = 0;

function saveStepName(key) {
  return key === 'supabase' ? 'Supabase' : 'LeanCloud';
}

function closeSaveProgress() {
  const wrap = document.querySelector('.save-progress');
  if (saveProgressTimer) { clearTimeout(saveProgressTimer); saveProgressTimer = 0; }
  if (!wrap) return;
  wrap.classList.remove('show');
  setTimeout(() => { if (wrap.parentNode) wrap.parentNode.removeChild(wrap); }, 260);
}

/* 通用任务进度面板：删除 / 切换数据库这类「一步或两步」的操作复用写入面板的样式
   opts: { title, subtitle, hint, steps: [{key, name}], doneTitle } */
function openTaskProgress(opts) {
  closeSaveProgress();
  opts = opts || {};
  const steps = (opts.steps && opts.steps.length) ? opts.steps : [{ key: 'main', name: '记录' }];

  const wrap = document.createElement('div');
  wrap.className = 'save-progress';
  wrap.innerHTML = `
    <div class="sp-panel" role="dialog" aria-modal="true" aria-live="polite">
      <div class="sp-head">
        <span class="sp-spinner" aria-hidden="true"></span>
        <div class="sp-head-text">
          <span class="sp-title">${escapeHtml(opts.title || '处理中…')}</span>
          <span class="sp-sub">${escapeHtml(opts.subtitle || '')}</span>
        </div>
      </div>
      <ul class="sp-steps">
        ${steps.map((s, i) => `
          <li class="sp-step pending" data-key="${s.key}">
            <span class="sp-idx">${i + 1}</span>
            <span class="sp-name">${escapeHtml(s.name || s.key)}</span>
            <span class="sp-state">等待处理</span>
          </li>`).join('')}
      </ul>
      <div class="sp-foot">
        <span class="sp-hint">${escapeHtml(opts.hint || '请勿关闭页面')}</span>
        <button class="sp-close" type="button" hidden>关闭</button>
      </div>
    </div>`;
  document.body.appendChild(wrap);
  requestAnimationFrame(() => wrap.classList.add('show'));

  const stepEls = {};
  steps.forEach(s => { stepEls[s.key] = wrap.querySelector(`.sp-step[data-key="${s.key}"]`); });

  function setStep(key, stateName, stateText) {
    const el = stepEls[key];
    if (!el) return;
    el.classList.remove('pending', 'writing', 'ok', 'replaced', 'fail', 'skip');
    el.classList.add(stateName);
    const st = el.querySelector('.sp-state');
    if (st) st.textContent = stateText;
  }

  function showClose(show) {
    const btn = wrap.querySelector('.sp-close');
    if (!btn) return;
    btn.hidden = !show;
    if (show && !btn.__wired) {
      btn.__wired = true;
      btn.addEventListener('click', () => closeSaveProgress());
    }
  }

  return {
    step: setStep,
    title(t) { const el = wrap.querySelector('.sp-title'); if (el) el.textContent = t; },
    subtitle(t) { const el = wrap.querySelector('.sp-sub'); if (el) el.textContent = t; },
    hint(t) { const el = wrap.querySelector('.sp-hint'); if (el) el.textContent = t; },
    /* 成功：收起转圈、给结果文案、1.1 秒后自动收起 */
    finish(result) {
      const spinner = wrap.querySelector('.sp-spinner');
      if (spinner) spinner.style.display = 'none';
      const ok = !(result && result.ok === false);
      wrap.classList.toggle('is-done', ok);
      wrap.classList.toggle('is-failed', !ok);
      this.title((result && result.title) || (ok ? '完成' : '失败'));
      if (result && result.sub) this.subtitle(result.sub);
      if (ok) setTimeout(() => closeSaveProgress(), 1100);
      else { showClose(true); this.hint('没有完成，确认原因后再决定是否重试'); }
    },
    /* 失败：转圈消失、保留面板让人看清原因 */
    fail(title, sub) {
      const spinner = wrap.querySelector('.sp-spinner');
      if (spinner) spinner.style.display = 'none';
      wrap.classList.add('is-failed');
      Object.keys(stepEls).forEach(k => {
        const el = stepEls[k];
        if (el && (el.classList.contains('pending') || el.classList.contains('writing'))) setStep(k, 'fail', '失败');
      });
      this.title(title || '操作失败');
      this.subtitle(sub || '请检查网络后重试');
      showClose(true);
    },
    close: closeSaveProgress
  };
}

/* plan: { lean: bool, supabase: bool, mode: 'create' | 'edit' } —— 只给本次真正要写的库排步骤，顺序与 db-dual 的写入顺序一致（先旧库后新库） */
function openSaveProgress(plan) {
  closeSaveProgress();
  const isEdit = !!(plan && plan.mode === 'edit');
  const keys = [];
  if (plan && plan.lean) keys.push('lean');
  if (plan && plan.supabase) keys.push('supabase');
  if (!keys.length) keys.push('lean');

  const wrap = document.createElement('div');
  wrap.className = 'save-progress';
  wrap.innerHTML = `
    <div class="sp-panel" role="dialog" aria-modal="true" aria-live="polite">
      <div class="sp-head">
        <span class="sp-spinner" aria-hidden="true"></span>
        <div class="sp-head-text">
          <span class="sp-title">${isEdit ? '正在保存修改' : '正在写入数据'}…</span>
          <span class="sp-sub">共 ${keys.length} 个数据库，按顺序${isEdit ? '保存' : '写入'}</span>
        </div>
      </div>
      <ul class="sp-steps">
        ${keys.map((k, i) => `
          <li class="sp-step pending" data-key="${k}">
            <span class="sp-idx">${i + 1}</span>
            <span class="sp-name">${escapeHtml(saveStepName(k))}</span>
            <span class="sp-state">等待写入</span>
          </li>`).join('')}
      </ul>
      <div class="sp-foot">
        <span class="sp-hint">写入过程中请不要关闭页面</span>
        <button class="sp-close" type="button" hidden>关闭</button>
      </div>
    </div>`;
  document.body.appendChild(wrap);
  requestAnimationFrame(() => wrap.classList.add('show'));

  const stepEls = {};
  keys.forEach(k => { stepEls[k] = wrap.querySelector(`.sp-step[data-key="${k}"]`); });

  function setStep(key, stateName, text) {
    const el = stepEls[key];
    if (!el) return;
    el.classList.remove('pending', 'writing', 'ok', 'replaced', 'fail', 'skip');
    el.classList.add(stateName);
    const st = el.querySelector('.sp-state');
    if (st) st.textContent = text;
  }

  const handle = {
    /* 接收 db.js 里 saveRecord 的 onStep 事件，实时改每一行的状态 */
    onStep(ev) {
      if (!ev) return;
      if (ev.phase === 'start') {
        setStep(ev.target, 'writing', isEdit ? '正在保存…' : '正在写入…');
        const t = wrap.querySelector('.sp-title');
        if (t) t.textContent = isEdit ? `正在保存到 ${ev.name}…` : `正在写入 ${ev.name}…`;
      } else if (ev.phase === 'done') {
        if (ev.ok) {
          if (ev.replaced) setStep(ev.target, 'replaced', '已存在数据，覆盖成功');
          else setStep(ev.target, 'ok', isEdit ? '保存成功！' : '写入成功！');
        } else if (ev.err && ev.err.indexOf('未同步 Supabase') !== -1) {
          setStep(ev.target, 'skip', '已跳过');
        } else {
          setStep(ev.target, 'fail', ev.err ? '写入失败' : '写入失败');
        }
      }
    },
    /* 写入流程结束：成功面板自动收起，失败时留着让人看清原因 */
    finish(result) {
      const spinner = wrap.querySelector('.sp-spinner');
      if (spinner) spinner.style.display = 'none';
      const t = wrap.querySelector('.sp-title');
      const s = wrap.querySelector('.sp-sub');
      const done = !!(result && result.ok);

      wrap.classList.toggle('is-done', done);
      wrap.classList.toggle('is-failed', !done);
      // 兜底：任何没收到 done 事件的步骤，按最终结果补状态
      keys.forEach(k => {
        const el = stepEls[k];
        if (!el) return;
        if (el.classList.contains('pending') || el.classList.contains('writing')) {
          const part = (result && result.parts || []).filter(p => p.name === saveStepName(k))[0];
          if (part && part.ok) setStep(k, part.replaced ? 'replaced' : 'ok', part.replaced ? '已存在数据，覆盖成功' : '写入成功！');
          else if (part && !part.ok) setStep(k, 'fail', '写入失败');
        }
      });

      if (done) {
        if (t) t.textContent = isEdit
          ? ((result && result.replaced) ? '修改已保存 · 已覆盖当天记录' : '修改已保存')
          : ((result && result.replaced) ? '写入完成 · 已覆盖当天记录' : '写入完成');
        if (s) s.textContent = result.description || '';
        setTimeout(() => closeSaveProgress(), 1200);
      } else {
        if (t) t.textContent = (result && result.title) || '写入失败';
        if (s) s.textContent = (result && result.description) || '请检查网络后重试';
        const btn = wrap.querySelector('.sp-close');
        if (btn) { btn.hidden = false; btn.addEventListener('click', () => closeSaveProgress()); }
        const hint = wrap.querySelector('.sp-hint');
        if (hint) hint.textContent = '没有全部写入成功，确认原因后再决定是否重试';
      }
    },
    /* 双写模块本身抛错（网络 / 代码异常） */
    fail(err) {
      const spinner = wrap.querySelector('.sp-spinner');
      if (spinner) spinner.style.display = 'none';
      wrap.classList.add('is-failed');
      keys.forEach(k => {
        const el = stepEls[k];
        if (el && (el.classList.contains('pending') || el.classList.contains('writing'))) setStep(k, 'fail', '写入失败');
      });
      const t = wrap.querySelector('.sp-title');
      const s = wrap.querySelector('.sp-sub');
      if (t) t.textContent = '写入失败';
      if (s) s.textContent = '双写模块出错：' + ((err && err.message) || '未知错误');
      const btn = wrap.querySelector('.sp-close');
      if (btn) { btn.hidden = false; btn.addEventListener('click', () => closeSaveProgress()); }
    }
  };

  return handle;
}

// ========== TDesign Popconfirm 气泡确认 ==========
let activePopconfirm = null;

function closePopconfirm() {
  if (activePopconfirm) {
    activePopconfirm.remove();
    activePopconfirm = null;
  }
}

// theme: warning（编辑，中等风险，黄色）/ danger（删除，高危，红色）
function popconfirm(opts) {
  closePopconfirm();
  const { anchor, theme = 'warning', title = '', description = '', confirmText = '确认', cancelText = '取消', onConfirm } = opts;

  const el = document.createElement('div');
  el.className = `t-popconfirm ${theme}`;
  const iconPath = theme === 'danger'
    ? '<path d="M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20zm1 14h-2v2h2v-2zm0-9h-2v6h2V7z"/>'
    : '<path d="M12 2 1 21h22L12 2zm-1 14h2v2h-2v-2zm0-6h2v4h-2v-4z"/>';
  el.innerHTML = `
    <div class="t-popconfirm-head">
      <svg viewBox="0 0 24 24" fill="currentColor" class="pc-icon">${iconPath}</svg>
      <div class="pc-text">
        <div class="pc-title">${escapeHtml(title)}</div>
        ${description ? `<div class="pc-desc">${escapeHtml(description)}</div>` : ''}
      </div>
    </div>
    <div class="t-popconfirm-actions">
      <button class="pc-btn" type="button" data-act="cancel">${escapeHtml(cancelText)}</button>
      <button class="pc-btn primary" type="button" data-act="confirm">${escapeHtml(confirmText)}</button>
    </div>
  `;
  document.body.appendChild(el);

  // 定位：锚点按钮上方居中，放不下就翻到下方
  const rect = anchor.getBoundingClientRect();
  const ew = el.offsetWidth, eh = el.offsetHeight;
  let left = rect.left + rect.width / 2 - ew / 2;
  left = Math.max(12, Math.min(left, window.innerWidth - ew - 12));
  let top = rect.top - eh - 10;
  if (top < 12) top = rect.bottom + 10;
  el.style.left = left + 'px';
  el.style.top = top + 'px';

  el.querySelector('[data-act="cancel"]').addEventListener('click', closePopconfirm);
  el.querySelector('[data-act="confirm"]').addEventListener('click', function () {
    closePopconfirm();
    onConfirm && onConfirm();
  });

  // 点气泡外任意处关闭
  setTimeout(() => {
    const onDocClick = (e) => {
      if (!el.isConnected) { document.removeEventListener('click', onDocClick, true); return; }
      if (!el.contains(e.target)) {
        closePopconfirm();
        document.removeEventListener('click', onDocClick, true);
      }
    };
    document.addEventListener('click', onDocClick, true);
  }, 0);

  activePopconfirm = el;
}

// ========== 表单初始化 ==========
function initTimeSelect() {
  const shiftSelect = document.getElementById('record-shift');
  const shiftStart = document.getElementById('shift-start');
  const shiftEnd = document.getElementById('shift-end');
  const shiftStart2 = document.getElementById('shift-start2');
  const shiftEnd2 = document.getElementById('shift-end2');
  const mealStart = document.getElementById('meal-start');
  const mealEnd = document.getElementById('meal-end');
  const workHoursTip = document.getElementById('work-hours-tip');
  const moneyInput = document.getElementById('record-money');
  const allowanceInput = document.getElementById('record-allowance');
  const dateInput = document.getElementById('record-date');
  if (!shiftSelect || !shiftStart || !shiftEnd || !shiftStart2 || !shiftEnd2 || !mealStart || !mealEnd || !workHoursTip || !moneyInput || !allowanceInput || !dateInput) return;
  const allHours = Array.from({ length: 24 }, (_, i) => `${String(i).padStart(2, '0')}:00`);
  const allOpts = allHours.map(h => `<option value="${h}">${h}</option>`).join('');
  const workOpts = allHours.filter(h => parseInt(h) >= 8).map(h => `<option value="${h}">${h}</option>`).join('');
  const defaultOpt = '<option value="">请选择</option>';
  shiftStart.innerHTML = defaultOpt + workOpts;
  shiftStart2.innerHTML = defaultOpt + workOpts;
  shiftEnd.innerHTML = shiftEnd2.innerHTML = defaultOpt;
  shiftEnd.disabled = shiftEnd2.disabled = false;
  ['normal-time-row', 'normal-end-row', 'part2-start-row', 'part2-end-row', 'meal-wrap'].forEach(id => {
    document.getElementById(id)?.classList.add('hidden');
  });
  function setAllowanceByHour(hour) {
    const map = { 21: 15, 22: 20, 23: 25 };
    allowanceInput.value = map[hour] || 0;
  }
  function autoFillEnd(startEl, endEl) {
    if (!startEl.value) return;
    const endHour = (parseInt(startEl.value.split(':')[0]) + 9) % 24;
    endEl.value = `${String(endHour).padStart(2, '0')}:00`;
    setAllowanceByHour(endHour);
  }

  // 工具函数：时间字符串转总分钟
  function timeToMin(timeStr) {
    if (!timeStr) return null;
    const [h, m] = timeStr.split(':').map(Number);
    return h * 60 + m;
  }

  function calcWorkHours() {
    const total = calcRecordHours({
      shift: shiftSelect.value,
      shiftStart: shiftStart.value,
      shiftEnd: shiftEnd.value,
      shiftStart2: shiftStart2.value,
      shiftEnd2: shiftEnd2.value,
      mealStart: mealStart.value,
      mealEnd: mealEnd.value
    });
    workHoursTip.textContent = `有效工时：${total} 小时`;
    const hourly = getBaseWageByDate(dateInput.value || formatDate(new Date()));
    // 后台计算保留3位精度，输入框展示四舍五入2位
    const calcVal = round3(total * hourly);
    moneyInput.dataset.raw = calcVal; // 隐藏原始高精度值，用于提交
    moneyInput.value = calcVal.toFixed(2);
  }

  // 饭点开始/结束时间变化时重算
  mealStart.addEventListener('change', calcWorkHours);
  mealEnd.addEventListener('change', calcWorkHours);

  shiftSelect.addEventListener('change', () => {
    const val = shiftSelect.value;
    ['normal-time-row', 'normal-end-row', 'part2-start-row', 'part2-end-row', 'meal-wrap'].forEach(id => {
      document.getElementById(id)?.classList.add('hidden');
    });
    if (val === '休息') {
      shiftStart.value = shiftStart2.value = '';
      shiftEnd.innerHTML = shiftEnd2.innerHTML = defaultOpt;
      moneyInput.value = '';
      allowanceInput.value = 0;
      calcWorkHours();
      return;
    }
    if (['早班', '中班', '晚班'].includes(val)) {
      document.getElementById('normal-time-row')?.classList.remove('hidden');
      document.getElementById('normal-end-row')?.classList.remove('hidden');
      document.getElementById('meal-wrap')?.classList.remove('hidden');
    }
    if (val === '拼班') {
      ['normal-time-row', 'normal-end-row', 'part2-start-row', 'part2-end-row'].forEach(id => {
        document.getElementById(id)?.classList.remove('hidden');
      });
    }
    calcWorkHours();
  });
  shiftStart.addEventListener('change', () => {
    if (!shiftStart.value) {
      shiftEnd.innerHTML = defaultOpt;
      calcWorkHours();
      return;
    }
    const startH = parseInt(shiftStart.value.split(':')[0]);
    const afterOpts = allHours.filter(h => parseInt(h.split(':')[0]) > startH).map(h => `<option value="${h}">${h}</option>`).join('');
    shiftEnd.innerHTML = defaultOpt + afterOpts;
    autoFillEnd(shiftStart, shiftEnd);
    calcWorkHours();
  });
  shiftEnd.addEventListener('change', () => {
    setAllowanceByHour(parseInt(shiftEnd.value.split(':')[0]));
    calcWorkHours();
  });
  shiftStart2.addEventListener('change', () => {
    if (!shiftStart2.value) {
      shiftEnd2.innerHTML = defaultOpt;
      calcWorkHours();
      return;
    }
    const startH = parseInt(shiftStart2.value.split(':')[0]);
    const afterOpts = allHours.filter(h => parseInt(h.split(':')[0]) > startH).map(h => `<option value="${h}">${h}</option>`).join('');
    shiftEnd2.innerHTML = defaultOpt + afterOpts;
    autoFillEnd(shiftStart2, shiftEnd2);
    calcWorkHours();
  });
  shiftEnd2.addEventListener('change', () => {
    setAllowanceByHour(parseInt(shiftEnd2.value.split(':')[0]));
    calcWorkHours();
  });
  window.calcWorkHours = calcWorkHours;
}


// ========== 数据加载 ==========
let pendingLoadArgs = null; // 加载进行中被拦下的请求，等当前结束后补跑一次

async function loadData(retryCount = 0, autoRender = true, showLoading = true, autoStopLoading = true) {
  // 已有请求在跑：排队等它结束再补跑，避免刷新/保存后的重载被静默丢弃
  if (isLoading) {
    pendingLoadArgs = { autoRender, showLoading, autoStopLoading };
    return null;
  }
  isLoading = true;

  const wageBox = document.querySelector('.total-wage-box');
  const refreshBtn = document.getElementById('refresh-data-btn');

  if (showLoading && wageBox) {
    wageBox.classList.add('loading');
    refreshBtn?.classList.add('spinning');
  }

  try {
    let res = null;
    // 用循环重试代替原来的递归：递归会把自己的加载锁当成并发请求，导致重试被直接丢弃
    for (let attempt = 0; attempt <= 3; attempt++) {
      try {
        // 数据来源由页面顶部「数据库」下拉决定：LeanCloud 旧库 / Supabase 新库 / 全部
        res = await DB.readRecords();
        break;
      } catch (err) {
        if (attempt === 3) throw err;
        await new Promise(resolve => setTimeout(resolve, 1000));
      }
    }

    allBillList = res;
    // 统一按当期时薪重算基本工资（试用期 2700、转正 2900），保证「工时 × 时薪 = 基本工资」恒等
    allBillList.forEach(item => {
      if (!item.get) return;
      item.set('money', calcRecordBaseMoney(item));
    });
    recordDates = new Set(res.map(i => i.get('date') || ''));
    refreshDbSourceHint(allBillList.length);

    if (autoRender) {
      renderData(res);
      const now = new Date();
      // 无选中日期时，强制切换到当前计薪周期
      if (!selectedDate) {
        selectedDate = formatDate(now);
        const currentCycle = getCycleRange(now);
        currentYear = currentCycle.cycleStart.getFullYear();
        currentMonth = currentCycle.cycleStart.getMonth();
      }
      renderUserCalendar();
      renderAdminCalendar();
      renderTotalAndStat();
    }
    return res;
  } catch (e) {
    showAlert({ theme:'error', title:'数据加载失败', description:'请检查网络后刷新重试' });
    return null;
  } finally {
    isLoading = false;
    if (autoStopLoading && wageBox) {
      wageBox.classList.remove('loading');
      refreshBtn?.classList.remove('spinning');
    }
    if (pendingLoadArgs) {
      const next = pendingLoadArgs;
      pendingLoadArgs = null;
      setTimeout(() => loadData(0, next.autoRender, next.showLoading, next.autoStopLoading), 0);
    }
  }
}

// 当前「读取库」的库名：手动指定优先，否则跟随数据源
function dbReadLabel() {
  try {
    if (typeof DB !== 'undefined' && DB) {
      if (typeof DB.readLabel === 'function') return DB.readLabel();
      if (typeof DB.sourceLabel === 'function') return DB.sourceLabel();
    }
  } catch (e) { /* 用下面的兜底 */ }
  return 'LeanCloud';
}

// 记录页「已连接 · N 条」：数字跟本次拉取条数走，悬浮提示显示当前读取的库
// 读库 ≠ 写库时改成橙色「读 X · 写 Y」，避免以为改的是正在看的那个库
function refreshDbReadChip(count) {
  const chip = document.getElementById('db-read-chip');
  if (!chip) return;
  const n = (count === undefined || count === null) ? allBillList.length : count;
  const key = (typeof DB !== 'undefined' && DB) ? DB.getSource() : 'both';
  const read = (typeof DB !== 'undefined' && DB && typeof DB.resolveRead === 'function') ? DB.resolveRead(key) : 'lean';
  const mismatch = key !== 'both' && read !== key;
  const readName = dbReadLabel();
  const writeName = (typeof DB !== 'undefined' && DB) ? DB.sourceLabel(key) : '';
  chip.classList.remove('connecting', 'fail');
  chip.classList.toggle('mismatch', mismatch);
  chip.classList.toggle('ok', !mismatch);
  const txt = document.getElementById('db-read-chip-text');
  if (txt) txt.textContent = mismatch ? ('读 ' + readName + ' · 写 ' + writeName) : ('已连接 · ' + n + ' 条');
  chip.setAttribute('data-tip', mismatch
    ? ('当前读取：' + readName + '；写入：' + writeName)
    : ('当前读取：' + readName));
}

// 顶部「数据库」下拉的状态文案：说明当前这份数据是从哪个库来的
// 全部（双写）→ 双库双写；单选某个库 → 直接显示该库名称
function refreshDbSourceHint(count) {
  const el = document.getElementById('db-source-hint');
  if (typeof DB === 'undefined') return;
  const n = (count === undefined || count === null) ? allBillList.length : count;
  if (el) {
    const key = DB.getSource();
    el.textContent = key === 'both' ? '双库双写' : DB.sourceLabel(key);
  }
  refreshDbReadChip(n);
}

// ========== 管理列表渲染 ==========
function buildCycleMap(list) {
  const map = {};
  list.forEach(item => {
    const dateStr = item.get('date') || '';
    if (!dateStr) return;
    const { cycleStart, cycleEnd } = getCycleRange(new Date(dateStr));
    const key = `${formatDate(cycleStart)} ~ ${formatDate(cycleEnd)}`;
    if (!map[key]) map[key] = [];
    map[key].push(item);
  });
  Object.values(map).forEach(arr => arr.sort((a, b) => new Date(b.get('date')) - new Date(a.get('date'))));
  return map;
}

function renderData(list) {
  const adminList = document.getElementById('admin-list');
  if (!adminList) return;
  adminList.innerHTML = '';
  if (!list.length) {
    adminList.innerHTML = '<div style="text-align:center;color:#8e8e93;padding:20px;">暂无记录</div>';
    return;
  }

  const cycleMap = buildCycleMap(list);
  Object.keys(cycleMap).sort().reverse().forEach(key => {
    const records = cycleMap[key];
    const group = document.createElement('div');
    group.className = 'cycle-group';
    group.innerHTML = `
      <div class="cycle-header" data-cycle="${key}">
        <span>${key}</span>
        <span style="color:#8e8e93;font-size:12px;">${records.length} 条记录</span>
      </div>
    `;
    group.querySelector('.cycle-header').addEventListener('click', () => {
      openAdminCycleDetailPopup(key, records);
    });
    adminList.appendChild(group);
  });
}

// ========== 表单清空 ==========
function clearForm() {
  ['record-shift', 'shift-start', 'shift-end', 'shift-start2', 'shift-end2', 'meal-start', 'meal-end', 'record-allowance', 'record-money', 'record-remark', 'edit-id'].forEach(id => {
    const el = document.getElementById(id);
    if (el) el.value = '';
  });

  // 日期框保留当前选中日期（如果有），没有则用今天
  const dateInput = document.getElementById('record-date');
  if (dateInput) {
    dateInput.value = selectedDate || formatDate(new Date());
  }

  // 重置班次下拉并触发change事件，恢复到初始隐藏状态
  const shiftSelect = document.getElementById('record-shift');
  if (shiftSelect) {
    shiftSelect.value = '';
    shiftSelect.dispatchEvent(new Event('change'));
  }
}

// 管理员点日历日期：有记录 → 自动回填等同点编辑；无记录 → 空白表单进编辑
function enterEditModeForDate(dateStr) {
  const record = allBillList.find(item => item.get('date') === dateStr);

  const d = new Date(dateStr);
  const cyc = getCycleRange(d);
  currentYear = cyc.cycleStart.getFullYear();
  currentMonth = cyc.cycleStart.getMonth();
  selectedDate = dateStr;
  renderUserCalendar();
  renderAdminCalendar();

  const dateInput = document.getElementById('record-date');
  const shiftSelect = document.getElementById('record-shift');
  const shiftStart = document.getElementById('shift-start');
  const shiftEnd = document.getElementById('shift-end');
  const shiftStart2 = document.getElementById('shift-start2');
  const shiftEnd2 = document.getElementById('shift-end2');
  const mealStart = document.getElementById('meal-start');
  const mealEnd = document.getElementById('meal-end');
  const allowanceInput = document.getElementById('record-allowance');
  const moneyInput = document.getElementById('record-money');
  const remarkInput = document.getElementById('record-remark');
  const editIdInput = document.getElementById('edit-id');

  if (record) {
    // 有记录：直接回填表单（等同点编辑按钮），弹黄色编辑状态提示
    if (dateInput) dateInput.value = record.get('date') || dateStr;
    if (shiftSelect) {
      shiftSelect.value = record.get('shift') || '';
      shiftSelect.dispatchEvent(new Event('change'));
    }
    if (shiftStart) {
      shiftStart.value = record.get('shiftStart') || '';
      shiftStart.dispatchEvent(new Event('change'));
    }
    if (shiftEnd) shiftEnd.value = record.get('shiftEnd') || '';
    if (shiftStart2) shiftStart2.value = record.get('shiftStart2') || '';
    if (shiftEnd2) shiftEnd2.value = record.get('shiftEnd2') || '';
    if (mealStart) mealStart.value = record.get('mealStart') || '';
    if (mealEnd) mealEnd.value = record.get('mealEnd') || '';
    if (allowanceInput) allowanceInput.value = record.get('allowance') || 0;
    if (moneyInput) moneyInput.value = record.get('money') || '';
    if (remarkInput) remarkInput.value = record.get('title') || '';
    if (editIdInput) editIdInput.value = record.id;
    window.calcWorkHours?.();

    const cancelBtn = document.getElementById('cancel-edit-btn');
    if (cancelBtn) {
      cancelBtn.style.display = 'block';
      isEditMode = true;
    }
    showAlert({ theme: 'warning', title: '当前是编辑状态', description: `正在编辑 ${dateStr}，请谨慎操作，修改后点击保存生效` });
  } else {
    // 无记录：清空表单，只填日期，正常新增模式（不弹警告）
    clearForm();
    if (dateInput) dateInput.value = dateStr;
    const cancelBtn = document.getElementById('cancel-edit-btn');
    if (cancelBtn) cancelBtn.style.display = 'none';
    isEditMode = false;
  }
}

// ========== 日历渲染（合并重复逻辑） ==========
function renderCalendar(bodyId, titleId, isAdmin = false) {
  const calendarBody = document.getElementById(bodyId);
  const calendarTitle = document.getElementById(titleId);
  const currentCycleEl = document.getElementById('current-cycle');
  if (!calendarBody || !calendarTitle) return;

  const { cycleStart, cycleEnd } = getCycleRange(new Date(currentYear, currentMonth, 26));
  const displayText = `${formatDate(cycleStart)}~${formatDate(cycleEnd)}`;
  calendarTitle.innerText = displayText;
  if (!isAdmin && currentCycleEl) currentCycleEl.innerText = displayText;

  calendarBody.innerHTML = '';
  const days = [];
  const s = new Date(cycleStart);
  while (s <= cycleEnd) {
    days.push(new Date(s));
    s.setDate(s.getDate() + 1);
  }

  const firstDay = days[0].getDay();
  for (let i = 0; i < firstDay; i++) {
    const el = document.createElement('div');
    el.className = 'calendar-day other';
    calendarBody.appendChild(el);
  }

  days.forEach(date => {
    const dateStr = formatDate(date);
    const el = document.createElement('div');
    el.className = 'calendar-day';
    const record = allBillList.find(item => item.get('date') === dateStr);
    
    if (record) {
      const shift = record.get('shift') || '';
      el.classList.add(shift === '休息' ? 'rest' : 'has-record');
      el.innerHTML = `${date.getDate()}<div class="shift-tag">${shift}</div>`;
    } else {
      el.textContent = date.getDate();
    }

// 精准匹配选中日期，多次渲染也保留样式
if (dateStr === selectedDate) {
  el.classList.add('selected');
} else {
  el.classList.remove('selected');
}

    el.addEventListener('click', () => {
      selectedDate = dateStr;
      if (isAdmin) {
        // 管理员点日期：有记录 → 自动回填等同点编辑；无记录 → 空白表单进入编辑状态
        enterEditModeForDate(dateStr);
      }
      // 点击日历只刷新样式，不切换月份
      renderUserCalendar();
      renderAdminCalendar();
    });
    calendarBody.appendChild(el);
  });
}

function renderUserCalendar() { renderCalendar('calendar-body', 'calendar-title', false); }
function renderAdminCalendar() { renderCalendar('admin-calendar-body', 'admin-calendar-title', true); }

// ========== 统计与进度更新 ==========
function renderTotalAndStat(updateMainCard = true) {
  const totalWageNum = document.getElementById('total-wage-num');
  if (!totalWageNum) return;

  // 新增：同步更新用户页周期文本
  const currentCycleEl = document.getElementById('current-cycle');
  if (currentCycleEl) {
    const { cycleStart, cycleEnd } = getCycleRange();
    currentCycleEl.innerText = `${formatDate(cycleStart)}~${formatDate(cycleEnd)}`;
  }

  const statIds = ['stat-work-hours', 'stat-work-days', 'stat-21h-days', 'stat-22h-days', 'stat-23h-days', 'stat-base-money', 'stat-allowance'];
  const statEls = {};
  statIds.forEach(id => statEls[id] = document.getElementById(id));
  const cycleGroupList = document.getElementById('cycle-group-list');

  const { cycleStart, cycleEnd } = getCycleRange();
  const startStr = formatDate(cycleStart);
  const endStr = formatDate(cycleEnd);
  const currentList = allBillList.filter(item => {
    const d = item.get('date') || '';
    return d >= startStr && d <= endStr;
  });

  let totalWage = 0, totalHours = 0, workDays = 0;
  let day21 = 0, day22 = 0, day23 = 0, totalBase = 0, totalAllow = 0;

// 提取到外层
function timeToMin(timeStr) {
  if (!timeStr) return null;
  const [h, m] = timeStr.split(':').map(Number);
  return h * 60 + m;
}

// 2. 只做循环计算，不操作DOM
currentList.forEach(item => {
  const shift = item.get('shift') || '';
  if (shift === '休息') return;
  const money = safeNum(item.get('money'));
  const allow = safeNum(item.get('allowance'));
  const sEnd = item.get('shiftEnd') || '';
  const sEnd2 = item.get('shiftEnd2') || '';
  const mStart = item.get('mealStart') || '';
  const mEnd = item.get('mealEnd') || '';
  
  workDays++;
  totalBase += money;
  totalAllow += allow;
  totalWage += money + allow;

  totalHours += calcRecordHours(item);

  // 统计晚班天数
  const endHoursArr = [];
  if (sEnd) endHoursArr.push(safeNum(sEnd.split(':')[0]));
  if (shift === '拼班' && sEnd2) endHoursArr.push(safeNum(sEnd2.split(':')[0]));
  if(endHoursArr.length >0){
    const lastEndHour = Math.max(...endHoursArr);
    if (lastEndHour === 21) day21++;
    if (lastEndHour === 22) day22++;
    if (lastEndHour === 23) day23++;
  }
});

// ========== 【循环结束！一次性更新所有DOM】 ==========
const finalWage = round2(totalWage);
currentCycleTotalWage = finalWage;
if (updateMainCard) {
  animateWageNumber(finalWage, PROGRESS_DURATION);
  // 悬赏进度环与工资数字共用同一份计算结果，不再从页面文本反算，避免百分比漂移
  animateProgress(calcWagePercent(finalWage));
}
// 按当前悬赏金额刷新金币雨数量
updateMoneyRain(finalWage);
if (statEls['stat-work-hours']) statEls['stat-work-hours'].innerText = totalHours.toFixed(1) + ' 小时';
if (statEls['stat-work-days']) statEls['stat-work-days'].innerText = workDays + ' 天';
if (statEls['stat-21h-days']) statEls['stat-21h-days'].innerText = day21 + ' 天';
if (statEls['stat-22h-days']) statEls['stat-22h-days'].innerText = day22 + ' 天';
if (statEls['stat-23h-days']) statEls['stat-23h-days'].innerText = day23 + ' 天';
if (statEls['stat-base-money']) statEls['stat-base-money'].innerText = '¥' + totalBase.toFixed(2);
if (statEls['stat-allowance']) statEls['stat-allowance'].innerText = '¥' + totalAllow.toFixed(2);

// 周期列表渲染，放到循环外，只执行一次
if (cycleGroupList) {
  cycleGroupList.innerHTML = '';
  const cycleMap = buildCycleMap(allBillList);
  Object.keys(cycleMap).sort().reverse().forEach(key => {
    const records = cycleMap[key];
    const group = document.createElement('div');
    group.className = 'cycle-group';
    group.innerHTML = `
      <div class="cycle-header" data-cycle="${key}">
        <span>${key}</span>
        <span style="color:#8e8e93;font-size:12px;">${records.length} 条记录</span>
      </div>
    `;
    group.querySelector('.cycle-header').addEventListener('click', () => {
      openCycleDetailPopup(key, records);
    });
    cycleGroupList.appendChild(group);
  });
}
}

// ========== 抽屉开合（全局）：记录页/详情抽屉/周期抽屉共用 ==========
let lastDrawerOpenAt = 0;   // 抬手打开抽屉后，系统还会补发一次 click，会打在刚出现的遮罩上把抽屉关掉

function openDrawerPanel(overlay) {
  if (!overlay) return;
  lastDrawerOpenAt = Date.now();
  overlay.classList.remove('ready');
  overlay.classList.add('open');
  void overlay.offsetHeight;        // 同步强制重排：先让面板落到初始位置，过渡才有起点可算
  overlay.classList.add('ready');   // 同一任务内的第二次改类，浏览器会正常播放滑入
  /* 抬手那一刻产生的 click 会落在刚滑出的面板上（可能点到某行记录），这 0.5s 内的 click 直接吞掉。
     用定时器移除，别用 once：万一这次没补发 click，once 会留下来把用户下一次正常点击吃掉。 */
  const strayClickGuard = function (ev) {
    if (Date.now() - lastDrawerOpenAt < 500) { ev.stopPropagation(); ev.preventDefault(); }
    document.removeEventListener('click', strayClickGuard, true);
  };
  document.addEventListener('click', strayClickGuard, true);
  setTimeout(function () { document.removeEventListener('click', strayClickGuard, true); }, 500);
}

function closeDrawerPanel(overlay) {
  if (!overlay) return;
  overlay.classList.remove('ready');   // 面板滑出
  overlay.classList.remove('open');    // 遮罩淡出
}

// ========== 周期详情弹窗（合并公共逻辑） ==========
// records：当前这一页要渲染的记录；allRecords：整个周期（供“查看本期总工资”统计用）
function buildDetailList(listEl, records, showActions = false, allRecords = null, showCalc = true) {
  const statRecords = allRecords || records;
  const calcBtn = document.createElement('button');
  calcBtn.innerText = '查看本期总工资';
  calcBtn.className = 'cycle-calc-btn';
calcBtn.onclick = function (e) {
  e.stopPropagation();
  e.preventDefault();
  this.blur();

  let totalHours = 0, totalBase = 0, totalAllow = 0, totalWage = 0, workDays = 0;
  statRecords.forEach(item => {
    const shift = item.get('shift') || '';
    if (shift === '休息') return;
    workDays++;

    const money = safeNum(item.get('money'));
    const allow = safeNum(item.get('allowance'));
    totalBase += money;
    totalAllow += allow;
    totalWage += money + allow;

    totalHours += calcRecordHours(item);
  });

  document.getElementById('cycle-total-title').innerText = `${listEl.dataset.cycle} 工资统计`;
  document.getElementById('cycle-total-info').innerHTML = `
    出勤天数：${workDays} 天<br>
    总工时：${totalHours.toFixed(2)} 小时<br>
    总基本工资：¥${totalBase.toFixed(2)}<br>
    总加班补贴：¥${totalAllow.toFixed(2)}<br>
    <hr style="margin:8px 0;border:1px solid rgba(0,0,0,0.1);">
    <strong>本期总工资：¥${round2(totalWage).toFixed(2)}</strong>
  `;
  document.getElementById('cycle-total-overlay').classList.add('show');
  /* 弹窗自身是全屏遮罩，不再锁 body：锁了会触发 iOS 整页重排，动画反而生硬 */
};
  if (showCalc) listEl.appendChild(calcBtn);

  records.forEach(item => {
    const date = item.get('date') || '';
    const time = new Date(item.createdAt);
    // 新库（Supabase）行对外暴露的 createdAt 已是 Date；万一取不到就只显示日期，避免出现 NaN:NaN:NaN
    const timeStr = isNaN(time.getTime())
      ? `${date}`
      : `${date} ${String(time.getHours()).padStart(2,'0')}:${String(time.getMinutes()).padStart(2,'0')}:${String(time.getSeconds()).padStart(2,'0')}`;
    const shift = item.get('shift') || '';
    const s1 = item.get('shiftStart') || '';
    const e1 = item.get('shiftEnd') || '';
    const s2 = item.get('shiftStart2') || '';
    const e2 = item.get('shiftEnd2') || '';
    const meal = item.get('mealStart') || '';
    const money = safeNum(item.get('money')); // 补全：读取数据库存储的基本工资
    const allow = safeNum(item.get('allowance'));
    const remark = item.get('title') || '无';

    // 直接用数据库存储的基本工资+补贴，和表格明细完全一致
    const dailyTotal = round2(money + allow);

    let timeInfo = shift === '拼班'
      ? `${s1 && e1 ? s1+'-'+e1 : '未设置'} / ${s2 && e2 ? s2+'-'+e2 : '未设置'}`
      : `${s1}-${e1}`;

let mealLine = '';
const mStart = item.get('mealStart') || '';
const mEnd = item.get('mealEnd') || '';
if(mStart){
  if(mEnd){
    mealLine = `<div class="info-line">饭点：${mStart}-${mEnd}</div>`;
  }else{
    // 只填开始，默认1小时
    const [h, m] = mStart.split(':').map(Number);
    mealLine = `<div class="info-line">饭点：${mStart}-${String(h+1).padStart(2,'0')}:${String(m).padStart(2,'0')}</div>`;
  }
}


    const itemEl = document.createElement('div');
    itemEl.className = 'cycle-detail-item';
    itemEl.innerHTML = `
      <span class="date-text">${escapeHtml(timeStr)}</span>
      <div class="info-line">班次：${escapeHtml(shift)} | 时间：${escapeHtml(timeInfo)}</div>
      ${mealLine}
      <div class="info-line">当日工资：<span class="money">¥${dailyTotal.toFixed(2)}</span> | 备注：${escapeHtml(remark)}</div>
      ${showActions ? `
        <div class="item-op" style="margin-top:12px;gap:12px;">
          <button class="btn-sm btn-edit">编辑</button>
          <button class="btn-sm btn-del">删除</button>
        </div>
      ` : ''}
    `;

    // 编辑/删除需要的数据统一走 dataset 赋值：
    // 备注里带英文引号也不会把 HTML 属性拼接打断，同时备注内容已被转义
    if (showActions) {
      const editBtn = itemEl.querySelector('.btn-edit');
      const delBtn = itemEl.querySelector('.btn-del');
      if (editBtn) {
        Object.assign(editBtn.dataset, {
          id: item.id,
          date,
          shift,
          shiftStart: s1,
          shiftEnd: e1,
          shiftStart2: s2,
          shiftEnd2: e2,
          mealStart: meal,
          mealEnd: item.get('mealEnd') || '',
          allowance: allow,
          money,
          remark
        });
      }
      if (delBtn) {
        delBtn.dataset.id = item.id;
        // 带上日期：新库里 objectId 对不上时，双写层按日期兜底删除，避免残留同一天的第二条
        delBtn.dataset.date = item.get('date') || '';
      }
    }

    listEl.appendChild(itemEl);
  });
}

// ========== 周期详情分页（10 条/页，参考 TDesign Pagination） ==========
const PAGE_SIZE = 10;
let cycleDetailState = { key: '', records: [], showActions: false, page: 1 };

// 页码序列：首尾页 + 当前页相邻页，跳号处折叠成省略号（同 TDesign 的规则）
function buildPagerItems(current, pages) {
  if (pages <= 7) return Array.from({ length: pages }, (_, i) => i + 1);
  const keep = new Set([1, pages, current - 1, current, current + 1]);
  const nums = Array.from(keep).filter(n => n >= 1 && n <= pages).sort((a, b) => a - b);
  const items = [];
  let prev = 0;
  nums.forEach(n => {
    if (prev && n - prev > 1) items.push('gap');
    items.push(n);
    prev = n;
  });
  return items;
}

function renderCyclePager() {
  const pager = document.getElementById('cycle-detail-pager');
  if (!pager) return;

  const total = cycleDetailState.records.length;
  if (!total) {
    pager.innerHTML = '';
    return;
  }

  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const current = Math.min(cycleDetailState.page, pages);
  const pageBtns = buildPagerItems(current, pages).map(it => it === 'gap'
    ? '<span class="pg-gap">···</span>'
    : `<button class="pg-btn${it === current ? ' active' : ''}" data-page="${it}" type="button">${it}</button>`
  ).join('');

  pager.innerHTML = `
    <div class="t-pagination">
      <button class="pg-btn" data-page="${current - 1}" type="button"${current === 1 ? ' disabled' : ''}>‹</button>
      ${pageBtns}
      <button class="pg-btn" data-page="${current + 1}" type="button"${current === pages ? ' disabled' : ''}>›</button>
    </div>
    <div class="pg-total">共 ${total} 条记录 · 第 ${current}/${pages} 页</div>
  `;
}

function renderCycleDetailPage() {
  const list = document.getElementById('cycle-detail-record-list');
  if (!list) return;

  const st = cycleDetailState;
  const start = (st.page - 1) * PAGE_SIZE;
  const pageRecords = st.records.slice(start, start + PAGE_SIZE);

  list.innerHTML = '';
  list.dataset.cycle = st.key;
  // “查看本期总工资”只在第一页出现，统计始终按整个周期算
  buildDetailList(list, pageRecords, st.showActions, st.records, st.page === 1);
  renderCyclePager();
}

// ========== 回到顶部（参考 TDesign BackTop：圆形、只有图标） ==========
const backTopPairs = [];

// 自己实现缓动滚动：不依赖 scrollTo 的 smooth 参数（部分 WebView 声明支持却不生效）
function smoothScrollTop(scroller, duration = 420) {
  const start = scroller.scrollTop;
  if (start <= 0) return;
  const startTime = performance.now();

  function step(now) {
    const t = Math.min((now - startTime) / duration, 1);
    const eased = 1 - Math.pow(1 - t, 3);
    scroller.scrollTop = start * (1 - eased);
    if (t < 1) {
      requestAnimationFrame(step);
    } else {
      scroller.scrollTop = 0;
    }
  }
  requestAnimationFrame(step);
}

function setupBackTop(btnId, scrollerId) {
  const btn = document.getElementById(btnId);
  const scroller = document.getElementById(scrollerId);
  if (!btn || !scroller) return;

  const update = () => {
    btn.classList.toggle('show', scroller.scrollTop > 100);
  };

  scroller.addEventListener('scroll', update, { passive: true });
  btn.addEventListener('click', function (e) {
    e.stopPropagation();
    e.preventDefault();
    smoothScrollTop(scroller);
  });

  backTopPairs.push({ update });
  update();
}

function refreshBackTops() {
  backTopPairs.forEach(p => p.update());
}

function openCycleDetailPopup(cycleKey, records, showActions = false) {
  const title = document.getElementById('cycle-detail-title');
  const overlay = document.getElementById('cycle-detail-overlay');
  const body = document.getElementById('cycle-detail-body');
  if (!title || !overlay) return;

  cycleDetailState = { key: cycleKey, records: records || [], showActions: showActions, page: 1 };
  title.innerText = cycleKey;
  renderCycleDetailPage();

  if (body) body.scrollTop = 0;
  openDrawerPanel(overlay);
  requestAnimationFrame(refreshBackTops);
  /* 抽屉本身是全屏 fixed 遮罩，已挡住背景滚动；不再锁 body，避免 iOS 整页重排 */
}

function openAdminCycleDetailPopup(cycleKey, records) {
  openCycleDetailPopup(cycleKey, records, true);
}

// ========== 数据库下拉：自定义圆角下拉（展开动效 / 键盘操作） ==========
// 原生 select 仍然是唯一的数据源：这里只负责外观与交互，
// 选择后写回 sel.value 并派发 change，原有「切换即重拉」逻辑完全不变。
function initDbSelectUI(sel) {
  const wrap = document.getElementById('db-select');
  const btn = document.getElementById('db-select-btn');
  const textEl = document.getElementById('db-select-text');
  const panel = document.getElementById('db-select-panel');
  if (!wrap || !btn || !textEl || !panel || !sel) return;

  const HINTS = {
    both: '两个库都写，默认读 LeanCloud',
    lean: '只读写 LeanCloud',
    supabase: '只读写 Supabase'
  };

  panel.innerHTML = Array.from(sel.options).map(function (o, i) {
    return '<button type="button" class="db-select-opt" role="option" data-value="' + o.value + '" style="--i:' + i + '">' +
      '<span class="db-select-opt-main">' + o.textContent + '</span>' +
      '<span class="db-select-opt-hint">' + (HINTS[o.value] || '') + '</span>' +
      '<span class="db-select-opt-check" aria-hidden="true">✓</span>' +
    '</button>';
  }).join('');

  function sync() {
    const cur = sel.value;
    const opt = sel.options[sel.selectedIndex];
    textEl.textContent = opt ? opt.textContent : '—';
    Array.prototype.forEach.call(panel.querySelectorAll('.db-select-opt'), function (b) {
      const on = b.getAttribute('data-value') === cur;
      b.classList.toggle('active', on);
      b.setAttribute('aria-selected', on ? 'true' : 'false');
    });
  }

  function open() {
    wrap.classList.add('open');
    btn.setAttribute('aria-expanded', 'true');
    try { panel.focus({ preventScroll: true }); } catch (e) { panel.focus(); }
  }

  function close() {
    wrap.classList.remove('open');
    btn.setAttribute('aria-expanded', 'false');
  }

  btn.addEventListener('click', function (e) {
    e.stopPropagation();
    if (wrap.classList.contains('open')) close(); else open();
  });

  panel.addEventListener('click', function (e) {
    const opt = e.target.closest('.db-select-opt');
    if (!opt) return;
    e.stopPropagation();
    const val = opt.getAttribute('data-value');
    close();
    if (sel.value === val) { sync(); return; }  // 没变就不重启一次拉取
    sel.value = val;
    sel.dispatchEvent(new Event('change', { bubbles: true }));
    sync();
  });

  document.addEventListener('click', function (e) {
    if (!wrap.contains(e.target) && !panel.contains(e.target)) close();
  });

  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape') { close(); return; }
    if (!wrap.classList.contains('open')) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const items = Array.prototype.slice.call(panel.querySelectorAll('.db-select-opt'));
      const idx = items.indexOf(document.activeElement);
      let next = idx < 0 ? 0 : idx + (e.key === 'ArrowDown' ? 1 : -1);
      next = Math.max(0, Math.min(items.length - 1, next));
      items[next].focus();
    } else if (e.key === 'Tab') {
      close();
    }
  });

  // 别处（含代码里）改了 select 的值，显示也要跟上
  sel.addEventListener('change', sync);

  sync();
  // 自检 / 调试入口
  window.__DB_SELECT_UI__ = {
    open: open,
    close: close,
    sync: sync,
    isOpen: function () { return wrap.classList.contains('open'); }
  };
}

// ========== 通用自定义下拉：班次 / 上下班时间 ==========
// 原生 select 仍是数据源与事件载体（脚本里既有 .value 赋值、innerHTML 重建、disabled 切换都照旧生效），
// 这里只把外观和展开动效换成圆角面板，并保证面板与 select 的值实时同步。
function initCustomSelect(sel) {
  if (!sel || sel.__csReady) return null;
  sel.__csReady = true;

  const isForm = sel.classList.contains('form-input');
  const isTime = sel.classList.contains('time-select');

  const wrap = document.createElement('div');
  wrap.className = 'cs' + (isForm ? ' cs-form' : '') + (isTime ? ' cs-time' : '');
  sel.parentNode.insertBefore(wrap, sel);
  wrap.appendChild(sel);
  sel.classList.add('cs-native');
  sel.setAttribute('tabindex', '-1');

  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'cs-btn';
  btn.setAttribute('aria-haspopup', 'listbox');
  btn.setAttribute('aria-expanded', 'false');

  const textEl = document.createElement('span');
  textEl.className = 'cs-text';

  const caret = document.createElement('span');
  caret.className = 'cs-caret';
  caret.setAttribute('aria-hidden', 'true');
  caret.innerHTML = '<svg viewBox="0 0 12 8" width="11" height="8" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><path d="M1 1l5 5 5-5"/></svg>';

  btn.appendChild(textEl);
  btn.appendChild(caret);

  const panel = document.createElement('div');
  panel.className = 'cs-panel';
  panel.setAttribute('role', 'listbox');
  panel.tabIndex = -1;

  wrap.appendChild(btn);
  // 面板挂到 body：上下班时间行带 overflow:hidden 与 transform，挂在行内会被裁掉/被变换影响
  document.body.appendChild(panel);
  panel.__wrap = wrap;
  wrap.__panel = panel;   // 自检/调试用：从包裹层能拿到它的面板
  panel.setAttribute('aria-hidden', 'true');

  function syncState() {
    const dis = sel.disabled;
    btn.disabled = dis;
    wrap.classList.toggle('disabled', dis);
    if (dis) close();   // 变灰时连带收起正在展开的面板
  }

  function sync() {
    const opt = sel.options[sel.selectedIndex];
    const v = sel.value;
    textEl.textContent = (opt && opt.textContent) ? opt.textContent : '请选择';
    wrap.classList.toggle('is-empty', !v);
    Array.prototype.forEach.call(panel.children, function (b) {
      if (!b.classList || !b.classList.contains('cs-opt')) return;
      const on = b.getAttribute('data-value') === v;
      b.classList.toggle('active', on);
      b.setAttribute('aria-selected', on ? 'true' : 'false');
    });
    syncState();
  }

  function rebuild() {
    const opts = Array.prototype.slice.call(sel.options);
    panel.innerHTML = '';
    if (!opts.length) {
      const empty = document.createElement('div');
      empty.className = 'cs-empty';
      empty.textContent = '暂无可选项';
      panel.appendChild(empty);
      sync();
      return;
    }
    opts.forEach(function (o, i) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'cs-opt';
      b.setAttribute('role', 'option');
      b.setAttribute('data-value', o.value);
      b.style.setProperty('--i', i);

      const label = document.createElement('span');
      label.className = 'cs-opt-text';
      label.textContent = o.textContent;

      const check = document.createElement('span');
      check.className = 'cs-opt-check';
      check.setAttribute('aria-hidden', 'true');
      check.textContent = '✓';

      b.appendChild(label);
      b.appendChild(check);
      panel.appendChild(b);
    });
    sync();
  }

  function closeAll() {
    document.querySelectorAll('.cs-panel.show').forEach(function (p) {
      p.classList.remove('show');
      p.setAttribute('aria-hidden', 'true');
      const w = p.__wrap;
      if (w) {
        w.classList.remove('open');
        const ob = w.querySelector('.cs-btn');
        if (ob) ob.setAttribute('aria-expanded', 'false');
      }
    });
  }

  // 面板用 fixed 定位跟着按钮走：行内裁切、滚动、窗口大小变化都不会跑位
  function place() {
    const r = btn.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const maxW = Math.min(320, vw - 16);
    panel.style.maxWidth = maxW + 'px';
    panel.style.minWidth = Math.min(Math.max(Math.round(r.width), 120), maxW) + 'px';
    if (isForm) panel.style.width = Math.round(r.width) + 'px';
    else panel.style.width = '';

    const pw = panel.offsetWidth || Math.round(r.width);
    let left = isTime ? (r.right - pw) : r.left;
    left = Math.max(8, Math.min(left, vw - pw - 8));
    panel.style.left = Math.round(left) + 'px';

    const ph = panel.offsetHeight || 0;
    const below = vh - r.bottom - 10;
    let top = r.bottom + 6;
    if (ph > below && (r.top - 10) > below) top = Math.max(8, r.top - 6 - ph);
    panel.style.top = Math.round(top) + 'px';
  }

  function open() {
    sync();
    closeAll();
    wrap.classList.add('open');
    btn.setAttribute('aria-expanded', 'true');
    panel.setAttribute('aria-hidden', 'false');
    place();
    panel.classList.add('show');
    const act = panel.querySelector('.cs-opt.active');
    if (act && act.scrollIntoView) {
      try { act.scrollIntoView({ block: 'nearest' }); } catch (e) {}
    }
    try { panel.focus({ preventScroll: true }); } catch (e) { panel.focus(); }
    // 页面滚动/窗口变化就收起，避免面板和按钮脱节
    window.addEventListener('scroll', close, { passive: true, once: true });
    window.addEventListener('resize', close, { once: true });
  }

  function close() {
    wrap.classList.remove('open');
    panel.classList.remove('show');
    // 焦点还在面板里时设 aria-hidden 会被浏览器拦下，先移出去
    const ae = document.activeElement;
    if (ae && panel.contains(ae) && typeof ae.blur === 'function') ae.blur();
    panel.setAttribute('aria-hidden', 'true');
    btn.setAttribute('aria-expanded', 'false');
  }

  btn.addEventListener('click', function (e) {
    e.stopPropagation();
    if (sel.disabled) return;
    if (wrap.classList.contains('open')) close(); else open();
  });

  panel.addEventListener('click', function (e) {
    const item = e.target.closest('.cs-opt');
    if (!item) return;
    e.stopPropagation();
    const v = item.getAttribute('data-value');
    close();
    if (sel.value === v) { sync(); return; }
    sel.value = v;                                   // 走下面的 value 拦截，界面自动同步
    sel.dispatchEvent(new Event('change', { bubbles: true }));
    sync();
  });

  document.addEventListener('click', function (e) {
    if (!wrap.contains(e.target) && !panel.contains(e.target)) close();
  });

  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape') { close(); return; }
    if (!wrap.classList.contains('open')) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const items = Array.prototype.slice.call(panel.querySelectorAll('.cs-opt'));
      const idx = items.indexOf(document.activeElement);
      let next = idx < 0 ? 0 : idx + (e.key === 'ArrowDown' ? 1 : -1);
      next = Math.max(0, Math.min(items.length - 1, next));
      if (items[next]) items[next].focus();
    } else if (e.key === 'Tab') {
      close();
    } else if (e.key === 'Enter' || e.key === ' ') {
      const cur = document.activeElement;
      if (cur && cur.classList && cur.classList.contains('cs-opt')) {
        e.preventDefault();
        cur.click();
      }
    }
  });

  // 脚本里直接给 select 赋 .value / .disabled 时，外观同步跟得上
  const vdesc = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value');
  if (vdesc && vdesc.get) {
    Object.defineProperty(sel, 'value', {
      configurable: true,
      get: function () { return vdesc.get.call(sel); },
      set: function (v) { vdesc.set.call(sel, v); sync(); }
    });
  }
  const ddesc = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'disabled');
  if (ddesc && ddesc.get) {
    Object.defineProperty(sel, 'disabled', {
      configurable: true,
      get: function () { return ddesc.get.call(sel); },
      set: function (v) { ddesc.set.call(sel, v); syncState(); }
    });
  }
  sel.addEventListener('change', sync);

  // 选项被整体重建（上下班时间会随班次重新 innerHTML）时，面板跟着重建
  let pendingRebuild = 0;
  const mo = new MutationObserver(function () {
    if (pendingRebuild) return;
    // 用 setTimeout 而不是 rAF：页面不在前台时 rAF 会被暂停，面板就会停在旧选项上
    pendingRebuild = setTimeout(function () {
      pendingRebuild = 0;
      rebuild();
      if (wrap.classList.contains('open')) place();
    }, 0);
  });
  mo.observe(sel, { childList: true, subtree: true });

  rebuild();
  sync();
  return { sync: sync, rebuild: rebuild, open: open, close: close };
}

function initCustomSelects() {
  ['record-shift', 'shift-start', 'shift-end', 'shift-start2', 'shift-end2'].forEach(function (id) {
    const sel = document.getElementById(id);
    if (sel) initCustomSelect(sel);
  });
}

// ========== 悬浮信息气泡（圆角、无箭头）==========
// 用法：给元素加 data-tip="文案"；气泡挂在 body 层用 fixed 定位，不会被卡片的 overflow 裁掉
// 手机上触摸不会悬停：给元素再加 data-tip-touch="1" 就会点一下显示 2.4s
function initHoverTips() {
  if (window._hoverTipsBound) return;
  window._hoverTipsBound = true;

  const tip = document.createElement('div');
  tip.className = 'hover-tip';
  tip.setAttribute('role', 'tooltip');
  document.body.appendChild(tip);

  let cur = null;
  let showTimer = 0;
  let hideTimer = 0;
  let touchTimer = 0;

  function place(el) {
    const r = el.getBoundingClientRect();
    const tw = tip.offsetWidth;
    const th = tip.offsetHeight;
    let top = r.top - th - 10;
    if (top < 8) top = r.bottom + 10;
    let left = r.left + r.width / 2;
    left = Math.max(tw / 2 + 10, Math.min(left, window.innerWidth - tw / 2 - 10));
    tip.style.left = Math.round(left) + 'px';
    tip.style.top = Math.round(top) + 'px';
  }

  function show(el) {
    const text = el.getAttribute('data-tip');
    if (!text) return;
    clearTimeout(hideTimer);
    cur = el;
    tip.textContent = text;
    place(el);
    tip.classList.add('show');
  }

  function hide() {
    clearTimeout(showTimer);
    clearTimeout(touchTimer);
    cur = null;
    tip.classList.remove('show');
  }
  window.__hideHoverTip = hide;

  document.addEventListener('mouseover', function (e) {
    const el = e.target && e.target.closest ? e.target.closest('[data-tip]') : null;
    if (!el || el === cur) return;
    clearTimeout(showTimer);
    showTimer = setTimeout(function () { show(el); }, 90);
  });

  document.addEventListener('mouseout', function (e) {
    const el = e.target && e.target.closest ? e.target.closest('[data-tip]') : null;
    if (!el) return;
    if (e.relatedTarget && el.contains(e.relatedTarget)) return;
    hide();
  });

  document.addEventListener('focusin', function (e) {
    const el = e.target && e.target.closest ? e.target.closest('[data-tip]') : null;
    if (el) show(el);
  });
  document.addEventListener('focusout', hide);

  document.addEventListener('touchstart', function (e) {
    const el = e.target && e.target.closest ? e.target.closest('[data-tip][data-tip-touch]') : null;
    if (!el) { hide(); return; }
    show(el);
    clearTimeout(touchTimer);
    touchTimer = setTimeout(hide, 2400);
  }, { passive: true });

  window.addEventListener('scroll', hide, { passive: true, capture: true });
  document.addEventListener('click', hide, true);
}

// ========== 记录页「已连接 · N 条」：只切换读取库，写入规则不变 ==========
let dbReadBusy = false;
const DB_READ_OPTS = [
  { v: 'lean', label: 'LeanCloud', hint: '从 LeanCloud 读取记录' },
  { v: 'supabase', label: 'Supabase', hint: '从 Supabase 读取记录' }
];

function renderDbReadPanel() {
  const panel = document.getElementById('db-read-panel');
  if (!panel || typeof DB === 'undefined') return;
  const cur = (typeof DB.resolveRead === 'function') ? DB.resolveRead() : 'lean';
  panel.innerHTML = DB_READ_OPTS.map(function (o, i) {
    const on = o.v === cur;
    return '<button type="button" class="db-select-opt' + (on ? ' active' : '') + '" role="option"' +
      ' aria-selected="' + on + '" data-v="' + o.v + '" style="--i:' + i + '">' +
      '<span class="db-select-opt-main">' + o.label + '</span>' +
      '<span class="db-select-opt-hint">' + o.hint + '</span>' +
      '<span class="db-select-opt-check">✓</span>' +
      '</button>';
  }).join('');
}

function openDbReadPanel() {
  const wrap = document.getElementById('db-read-select');
  const chip = document.getElementById('db-read-chip');
  const panel = document.getElementById('db-read-panel');
  if (!wrap || !panel) return;
  if (window.__hideHoverTip) window.__hideHoverTip();
  renderDbReadPanel();
  wrap.classList.add('open');
  panel.classList.add('show');
  panel.setAttribute('aria-hidden', 'false');
  if (chip) chip.setAttribute('aria-expanded', 'true');
}

function closeDbReadPanel() {
  const wrap = document.getElementById('db-read-select');
  const chip = document.getElementById('db-read-chip');
  const panel = document.getElementById('db-read-panel');
  if (wrap) wrap.classList.remove('open');
  if (panel) {
    // 收起前先把焦点移出面板：面板里还留着焦点时给祖先设 aria-hidden=true，浏览器会拦下并报警告
    const ae = document.activeElement;
    if (ae && panel.contains(ae) && typeof ae.blur === 'function') ae.blur();
    panel.classList.remove('show');
    panel.setAttribute('aria-hidden', 'true');
  }
  if (chip) chip.setAttribute('aria-expanded', 'false');
}

// 切换「读哪个库」：只写 localStorage 的读取开关，不动 activeDbSource / 双写
async function applyReadSource(next) {
  if (dbReadBusy || typeof DB === 'undefined' || typeof DB.setReadSource !== 'function') return;
  const cur = (typeof DB.resolveRead === 'function') ? DB.resolveRead() : '';
  if (next !== 'lean' && next !== 'supabase') return;
  if (next === cur) { refreshDbReadChip(); return; }

  dbReadBusy = true;
  const wrap = document.getElementById('db-read-select');
  const chip = document.getElementById('db-read-chip');
  const txt = document.getElementById('db-read-chip-text');
  const label = DB.sourceLabel(next);
  if (wrap) wrap.classList.add('busy');
  if (chip) { chip.disabled = true; chip.classList.add('connecting'); }
  if (txt) txt.textContent = '正在切换…';

  const p = openTaskProgress({
    title: '正在切换读取数据库…',
    subtitle: '目标：' + label,
    hint: '只改变「读哪个库」，写入仍是双库同步',
    steps: [
      { key: 'switch', name: '切换读取库' },
      { key: 'fetch', name: '拉取记录' }
    ]
  });
  p.step('switch', 'writing', '正在切换…');
  await new Promise(function (r) { setTimeout(r, 170); });

  DB.setReadSource(next);
  p.step('switch', 'ok', '切换成功');
  p.title('正在拉取数据…');
  p.step('fetch', 'writing', '正在拉取…');

  let list = null;
  try {
    list = await loadData(0, true, false, true);
  } catch (err) {
    list = null;
  }
  const n = (list && typeof list.length === 'number') ? list.length : null;

  if (n === null) {
    p.step('fetch', 'fail', '拉取失败');
    p.fail('切换读取失败', '读取库已指向「' + label + '」，但这次没拉到记录，可点右上角刷新重试');
  } else {
    p.step('fetch', 'ok', n + ' 条记录');
    p.finish({
      ok: true,
      title: '读取库已切换',
      sub: '正在读取「' + label + '」· 共 ' + n + ' 条记录'
    });
  }
  refreshDbReadChip(n);

  // 导出页若已渲染，跟着换数据（状态标签的悬浮提示也会一起更新）
  try {
    if (window.__WAGE_EXPORT__ && typeof window.__WAGE_EXPORT__.refreshData === 'function') {
      window.__WAGE_EXPORT__.refreshData();
    }
  } catch (e) { /* 忽略 */ }

  setTimeout(function () {
    dbReadBusy = false;
    if (wrap) wrap.classList.remove('busy');
    if (chip) { chip.disabled = false; chip.classList.remove('connecting'); }
    refreshDbReadChip();
  }, n === null ? 420 : 1340);
}

// 这条栏自带 backdrop-filter，会形成独立的层叠上下文：面板的 z-index 再高也压不过后面的日历卡片。
// 所以展开任意下拉时给整条栏加 panel-open，收起时去掉（CSS 里把栏抬到 z-index 120）
function initDbBarStack() {
  const bar = document.querySelector('.db-switch-bar');
  if (!bar) return;
  const sync = function () {
    bar.classList.toggle('panel-open', !!bar.querySelector('.db-select.open'));
  };
  const mo = new MutationObserver(sync);
  Array.prototype.forEach.call(bar.querySelectorAll('.db-select'), function (el) {
    mo.observe(el, { attributes: true, attributeFilter: ['class'] });
  });
  sync();
}

function initDbReadChip() {
  const wrap = document.getElementById('db-read-select');
  const chip = document.getElementById('db-read-chip');
  const panel = document.getElementById('db-read-panel');
  if (!wrap || !chip || !panel || typeof DB === 'undefined') return;

  chip.addEventListener('click', function (e) {
    e.stopPropagation();
    if (dbReadBusy) return;
    if (wrap.classList.contains('open')) closeDbReadPanel(); else openDbReadPanel();
  });

  panel.addEventListener('click', function (e) {
    const item = e.target.closest ? e.target.closest('.db-select-opt') : null;
    if (!item) return;
    e.stopPropagation();
    closeDbReadPanel();
    applyReadSource(item.getAttribute('data-v'));
  });

  document.addEventListener('click', function (e) {
    if (!wrap.contains(e.target) && !panel.contains(e.target)) closeDbReadPanel();
  });
  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape') closeDbReadPanel();
  });
  window.addEventListener('scroll', closeDbReadPanel, { passive: true, capture: true });
  window.addEventListener('resize', closeDbReadPanel);

  refreshDbReadChip(allBillList.length);
}

// ========== 页面初始化 ==========
document.addEventListener('DOMContentLoaded', function () {
  // ========== 数据库切换（全局）：读哪个库、增删改写到哪个库都跟着这个下拉走 ==========
  (function initDbSwitcher() {
    const sel = document.getElementById('db-source-select');
    if (!sel || typeof DB === 'undefined') return;
    sel.value = DB.getSource();
    initDbSelectUI(sel);
    refreshDbSourceHint(allBillList.length);
    initHoverTips();
    initDbReadChip();
    initDbBarStack();

    // 切换数据库：带冷却（面板期间下拉置灰），并把「切换 → 拉取 → 成功」全过程显示出来
    let dbSwitchBusy = false;
    sel.addEventListener('change', async function () {
      if (dbSwitchBusy) {
        // 兜底：冷却期内又改了值，只把显示拉回正在生效的库，不再触发第二次拉取
        this.value = DB.getSource();
        return;
      }
      dbSwitchBusy = true;

      const next = DB.setSource(this.value);
      // 全局切换：清掉手动「读取库」覆盖，让读源重新跟随数据源
      // 这样就做到「选 LeanCloud 就从 LeanCloud 读/删/改，选 Supabase 就走 Supabase」
      try { if (typeof DB.setReadSource === 'function') DB.setReadSource('auto'); } catch (e) { /* 忽略 */ }
      refreshDbReadChip();
      const label = DB.sourceLabel(next);
      const wrapEl = document.getElementById('db-select');
      const btnEl = document.getElementById('db-select-btn');
      if (wrapEl) wrapEl.classList.add('busy');
      if (btnEl) btnEl.disabled = true;

      const p = openTaskProgress({
        title: '正在切换数据库…',
        subtitle: `目标：${label}`,
        hint: '切换期间下拉暂时不可选',
        steps: [
          { key: 'switch', name: '切换数据库' },
          { key: 'fetch', name: '拉取记录' }
        ]
      });
      p.step('switch', 'writing', '正在切换…');

      // 先让第一帧的「正在切换…」落在面板上，再进真实拉取，避免一闪而过
      await new Promise(function (r) { setTimeout(r, 180); });
      p.step('switch', 'ok', '切换成功');
      p.title('正在拉取数据…');
      p.step('fetch', 'writing', '正在拉取…');

      let list = null;
      try {
        list = await loadData(0, true, false, true);
      } catch (err) {
        list = null;
      }
      const n = (list && typeof list.length === 'number') ? list.length : null;

      if (n === null) {
        p.step('fetch', 'fail', '拉取失败');
        p.fail('拉取数据失败', '切换已生效，但这次没拉到记录，可点右上角刷新重试');
      } else {
        p.step('fetch', 'ok', n + ' 条记录');
        p.finish({
          ok: true,
          title: '切换完成',
          sub: '拉取「' + label + '」数据成功 · 共 ' + n + ' 条记录'
        });
      }
      refreshDbSourceHint(n);

      // 导出页/概览页若已渲染，跟着换成新库的数据（标签的悬停提示也会一起刷新）
      try {
        if (window.__WAGE_EXPORT__ && typeof window.__WAGE_EXPORT__.refreshData === 'function') {
          window.__WAGE_EXPORT__.refreshData();
        }
      } catch (e) { /* 忽略 */ }

      // 冷却结束：下拉恢复可选（此时成功面板已开始收起）
      setTimeout(function () {
        dbSwitchBusy = false;
        if (wrapEl) wrapEl.classList.remove('busy');
        if (btnEl) btnEl.disabled = false;
      }, n === null ? 400 : 1340);
    });
  })();

  // 编辑/删除事件委托
// 编辑：回填表单（从记录按钮点击里抽出来，日历点日期进编辑也复用）
function doEditRecord(editBtn) {
  closeDrawerPanel(document.getElementById('cycle-detail-overlay'));
  enableBodyScroll();

  try {
    const data = editBtn.dataset;
    const targetDateStr = data.date;
    const targetDate = new Date(targetDateStr);

    const editCycle = getCycleRange(targetDate);
    currentYear = editCycle.cycleStart.getFullYear();
    currentMonth = editCycle.cycleStart.getMonth();
    selectedDate = targetDateStr;
    renderUserCalendar();
    renderAdminCalendar();

    const shiftSelect = document.getElementById('record-shift');
    const shiftStart = document.getElementById('shift-start');
    const shiftEnd = document.getElementById('shift-end');
    const shiftStart2 = document.getElementById('shift-start2');
    const shiftEnd2 = document.getElementById('shift-end2');
    const mealStart = document.getElementById('meal-start');

    const dateInput = document.getElementById('record-date');
    if (dateInput) dateInput.value = targetDateStr;

    if (shiftSelect) {
      shiftSelect.value = data.shift;
      shiftSelect.dispatchEvent(new Event('change'));
    }
    if (shiftStart) {
      shiftStart.value = data.shiftStart;
      shiftStart.dispatchEvent(new Event('change'));
    }
    if (shiftEnd) shiftEnd.value = data.shiftEnd;
    if (mealStart) mealStart.value = data.mealStart;
    const mealEndInput = document.getElementById('meal-end');
    if (mealEndInput) mealEndInput.value = data.mealEnd || '';

    if (data.shift === '拼班' && shiftStart2) {
      shiftStart2.value = data.shiftStart2;
      shiftStart2.dispatchEvent(new Event('change'));
      if (shiftEnd2) shiftEnd2.value = data.shiftEnd2;
    }

    const allowanceInput = document.getElementById('record-allowance');
    const moneyInput = document.getElementById('record-money');
    const remarkInput = document.getElementById('record-remark');
    const editIdInput = document.getElementById('edit-id');
    if (allowanceInput) allowanceInput.value = data.allowance;
    if (moneyInput) moneyInput.value = data.money;
    if (remarkInput) remarkInput.value = data.remark;
    if (editIdInput) editIdInput.value = data.id;

    window.calcWorkHours?.();
  } catch (err) {
    console.error('编辑回填异常：', err);
  }

  const cancelBtn = document.getElementById('cancel-edit-btn');
  if (cancelBtn) {
    cancelBtn.style.display = 'block';
    isEditMode = true;
  }
  showAlert({ theme: 'warning', title: '已进入编辑模式', description: '修改完成后点击保存即可生效' });

  setTimeout(() => {
    document.getElementById('record-money')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }, 350);
}

// 删除中的并发保护：面板期间重复点删除按钮不再叠加请求
let deleteInFlight = false;

async function doDeleteRecord(delBtn) {
  if (deleteInFlight) return;
  deleteInFlight = true;

  const p = openTaskProgress({
    title: '正在删除记录…',
    subtitle: '删除后无法恢复，请稍候',
    hint: '删除过程中请不要关闭页面',
    steps: [{ key: 'cloud', name: '删除云端记录' }]
  });
  p.step('cloud', 'writing', '正在删除…');

  let dual = null;
  try {
    // 双库删除：按顶部「数据库」下拉决定删旧库、删新库还是两边都删
    dual = await DB.removeRecord(delBtn.dataset.id, DB.getSource(), delBtn.dataset.date || '');
  } catch (err) {
    p.step('cloud', 'fail', '删除失败');
    p.fail('删除失败', '双写模块出错：' + ((err && err.message) || '未知错误'));
    deleteInFlight = false;
    return;
  }

  if (dual && dual.ok) {
    p.step('cloud', 'ok', '删除成功！');
    p.finish({ ok: true, title: '删除完成', sub: dual.description || '记录已从云端删除' });
    loadData();
    closeDrawerPanel(document.getElementById('cycle-detail-overlay'));
    enableBodyScroll();
  } else {
    p.step('cloud', 'fail', '删除失败');
    p.finish({ ok: false, title: (dual && dual.title) || '删除失败', sub: (dual && dual.description) || '请稍后重试' });
    // 没删成功就保留列表，避免看起来删掉了其实还在
    loadData();
  }
  deleteInFlight = false;
}

const recordList = document.getElementById('cycle-detail-record-list');
if (recordList) {
  recordList.addEventListener('click', function (e) {
    const editBtn = e.target.closest('.btn-edit');
    if (editBtn) {
      e.stopPropagation();
      e.preventDefault();
      editBtn.blur();
      popconfirm({
        anchor: editBtn,
        theme: 'warning',
        title: '确认编辑这条记录？',
        description: '编辑后将覆盖原数据，保存前可随时取消',
        confirmText: '编辑',
        onConfirm: () => doEditRecord(editBtn)
      });
      return;
    }

    const delBtn = e.target.closest('.btn-del');
    if (delBtn) {
      e.stopPropagation();
      e.preventDefault();
      delBtn.blur();
      popconfirm({
        anchor: delBtn,
        theme: 'danger',
        title: '确认删除这条记录？',
        description: '删除后无法恢复，请谨慎操作',
        confirmText: '删除',
        onConfirm: () => doDeleteRecord(delBtn)
      });
    }
  });
}
  // 登录相关
  const adminEntrance = document.getElementById('admin-entrance');
  const loginOverlay = document.getElementById('login-overlay');
  const adminPwdInput = document.getElementById('admin-pwd-input');
  const loginCancel = document.getElementById('login-cancel');
  const loginConfirm = document.getElementById('login-confirm');
  const userView = document.getElementById('user-view');
  const adminView = document.getElementById('admin-view');
  const backUserBtn = document.getElementById('back-user');
  const saveBtn = document.getElementById('save-btn');

  adminEntrance?.addEventListener('click', function (e) {
    e.stopPropagation();
    e.preventDefault();
    this.blur();
    loginOverlay?.classList.add('show');
    if (adminPwdInput) {
      adminPwdInput.value = '';
      /* 输入框晚 280ms 再聚焦：立刻聚焦会弹出键盘，键盘上滑正好撞上弹窗的入场动画 */
      setTimeout(function () { adminPwdInput.focus({ preventScroll: true }); }, 280);
    }
    /* 不锁 body：弹窗自己是全屏遮罩，锁了反而触发整页重排 */
  });

  loginCancel?.addEventListener('click', function (e) {
    e.stopPropagation();
    e.preventDefault();
    this.blur();
    loginOverlay?.classList.remove('show');
    enableBodyScroll();
  });

  function doLogin() {
    const pwd = adminPwdInput?.value.trim();
if (pwd === 'admin123') {
  localStorage.setItem('isAdminLoggedIn', 'true');
  loginOverlay?.classList.remove('show');
  enableBodyScroll();
  document.body.classList.add('admin-active');
  userView?.classList.add('hidden');
  adminView?.classList.remove('hidden');
  adminEntrance?.classList.add('hidden');
  const dateInput = document.getElementById('record-date');
  if (dateInput) dateInput.value = formatDate(new Date());

  // ✅ 新增：进入管理员页面时，强制重置取消按钮和编辑状态
  const cancelBtn = document.getElementById('cancel-edit-btn');
  if (cancelBtn) {
    cancelBtn.style.display = 'none'; // 隐藏取消按钮
  }
  clearForm(); // 清空表单和编辑状态

  setTimeout(() => loadData(), 300);
  showAlert({ theme:'success', title:'欢迎回来，管理员' });
} else {
      showAlert({ theme:'error', title:'密码错误', description:'请输入正确的管理员密码' });
    }
  }

  loginConfirm?.addEventListener('click', doLogin);
  adminPwdInput?.addEventListener('keydown', e => { if (e.key === 'Enter') doLogin(); });

backUserBtn?.addEventListener('click', function (e) {
  e.stopPropagation();
  e.preventDefault();
  this.blur();
  localStorage.removeItem('isAdminLoggedIn');
  document.body.classList.remove('admin-active');
  adminView?.classList.add('hidden');
  userView?.classList.remove('hidden');
  adminEntrance?.classList.remove('hidden');
  clearForm();
  renderTotalAndStat();
  renderUserCalendar();
  initTopMiniCards();
  showAlert({ theme:'info', title:'已返回用户页面' });

  // ✅ 新增：离开管理员页面时，强制重置取消按钮状态（可选，双重保险）
  const cancelBtn = document.getElementById('cancel-edit-btn');
  if (cancelBtn) {
    cancelBtn.style.display = 'none';
  }
});

  saveBtn?.addEventListener('click', async function (e) {
    e.stopPropagation();
    e.preventDefault();
    this.blur();

    const date = document.getElementById('record-date')?.value.trim();
    const shift = document.getElementById('record-shift')?.value;
    if (!date || !shift) {
      showAlert({ theme:'warning', title:'请选择日期和班次' });
      return;
    }

const data = {
  date, shift,
  shiftStart: document.getElementById('shift-start')?.value,
  shiftEnd: document.getElementById('shift-end')?.value,
  shiftStart2: document.getElementById('shift-start2')?.value,
  shiftEnd2: document.getElementById('shift-end2')?.value,
  mealStart: document.getElementById('meal-start')?.value,
  mealEnd: document.getElementById('meal-end')?.value,
  money: Math.round(safeNum(
    document.getElementById('record-money')?.dataset.raw ||
    document.getElementById('record-money')?.value || 0
  ) * 1e6) / 1e6,
  allowance: safeNum(document.getElementById('record-allowance')?.value),
  title: document.getElementById('record-remark')?.value.trim()
};

const editId = document.getElementById('edit-id')?.value.trim();

    // 写入前先弹出进度窗：真实写入顺序是「先旧库、再新库」，每一步都会立即回填状态
    const srcKey = (typeof DB.getSource === 'function') ? DB.getSource() : 'both';
    const srcDef = (DB.SOURCES && DB.SOURCES[srcKey]) || { targets: ['lean'] };
    const progress = openSaveProgress({
      lean: srcDef.targets.indexOf('lean') !== -1,
      supabase: srcDef.targets.indexOf('supabase') !== -1,
      mode: editId ? 'edit' : 'create'
    });

    // 写入期间锁住按钮：连点两次会真的写出两条，必须挡住
    saveBtn.disabled = true;

    try {
      // 双库写入：按顶部「数据库」下拉决定写旧库、写新库还是两边都写
      const dual = await DB.saveRecord({ editId, data, source: srcKey, onStep: progress.onStep });
      progress.finish(dual);
      // 以旧库为准：旧库没写进去就保留表单让用户重试，不刷新列表
      if (dual.ok) {
        clearForm();
        const cancelBtn = document.getElementById('cancel-edit-btn');
        if (cancelBtn) cancelBtn.style.display = 'none';
        isEditMode = false;
        loadData(0, true, false, true);
      }
    } catch (err) {
      progress.fail(err);
    } finally {
      saveBtn.disabled = false;
    }
  });
// 取消编辑按钮
const cancelEditBtn = document.getElementById('cancel-edit-btn');
cancelEditBtn?.addEventListener('click', function (e) {
  e.stopPropagation();
  e.preventDefault();
  this.blur();

  clearForm();
  this.style.display = 'none';
  showAlert({ theme:'info', title:'已取消编辑', description:'表单已清空，未做任何修改' });
  // 新增
isEditMode = false;

  // 重置为今日
  const today = new Date();
  const todayStr = formatDate(today);
  const dateInput = document.getElementById('record-date');
  if (dateInput) {
    dateInput.value = todayStr;
  }

  // 切换到当前年月 + 选中今日
  const resetCycle = getCycleRange(today);
  currentYear = resetCycle.cycleStart.getFullYear();
  currentMonth = resetCycle.cycleStart.getMonth();
  selectedDate = todayStr;

  // 重绘日历
  renderUserCalendar();
  renderAdminCalendar();
});

  // 详情弹窗
  const detailOverlay = document.getElementById('detail-overlay');
  const detailBody = document.getElementById('detail-body');

  /* 抽屉开合：先让遮罩可见并强制渲染一帧，再用 .ready 触发滑入。
     iOS Safari 不会为「刚变可见的元素」补算初始 transform，同帧改 visibility + transform 会直接跳到终点（看起来就是卡一下突然弹出）。 */
  function openDetailDrawer() {
    if (detailBody) detailBody.scrollTop = 0;
    openDrawerPanel(detailOverlay);
    requestAnimationFrame(refreshBackTops);
    /* 详情抽屉本身是全屏 fixed 遮罩，足够挡住背景滚动；不锁 body，避免 iOS 整页重排 */

  }

  /* 原「查看详细信息」按钮已删除，改为点整张悬赏金卡片展开详情 */
  const totalWageBox = document.getElementById('total-wage-box');
  /* 手指抬起就开抽屉，不等 click：iOS 的 click 要等触摸判定结束才派发，
     那几十到上百毫秒的空白正是「点了没反应、然后突然弹出」的来源 */
  let openedByPointerAt = 0;
  totalWageBox?.addEventListener('click', function (e) {
    // 卡片里的刷新按钮、加载遮罩不触发详情
    if (e.target.closest && (e.target.closest('#refresh-data-btn') || e.target.closest('.loading-overlay'))) return;
    totalWageBox.classList.remove('is-pressed');
    if (Date.now() - openedByPointerAt < 500) return;   // 已经由 pointerup 打开过，别再开一次把动画从头重启
    openDetailDrawer();
  });

  /* iOS Safari / 主屏 Web App 不响应 :active，用指针与触摸事件手动驱动按压缩放 */
  let pressTimer = null;
  let cardPressStart = null;
  const pressOn = function (e) {
    clearTimeout(pressTimer);
    totalWageBox.classList.add('is-pressed');
    if (window.setCardPressState) window.setCardPressState(totalWageBox, true);
    const pt = (e.touches && e.touches[0]) || e;
    cardPressStart = {
      x: pt && pt.clientX,
      y: pt && pt.clientY,
      t: Date.now(),
      skip: !!(e.target.closest && (e.target.closest('#refresh-data-btn') || e.target.closest('.loading-overlay')))
    };
  };
  const pressOff = function (delay) {
    clearTimeout(pressTimer);
    pressTimer = setTimeout(function () {
      totalWageBox.classList.remove('is-pressed');
      if (window.setCardPressState) window.setCardPressState(totalWageBox, false);
    }, delay || 0);
  };
  const pressRelease = function (e, openDrawer) {
    pressOff(140);
    const start = cardPressStart;
    cardPressStart = null;
    if (!openDrawer || !start || start.skip) return;
    const pt = (e.changedTouches && e.changedTouches[0]) || e;
    const moved = (typeof pt.clientX === 'number')
      ? Math.sqrt(Math.pow(pt.clientX - start.x, 2) + Math.pow(pt.clientY - start.y, 2))
      : 0;
    if (moved > 12 || Date.now() - start.t > 800) return;   // 滑动/长按不算点击
    openedByPointerAt = Date.now();
    openDetailDrawer();
  };
  ['pointerdown', 'touchstart'].forEach(function (t) {
    totalWageBox.addEventListener(t, pressOn, { passive: true });
  });
  ['pointerup', 'touchend'].forEach(function (t) {
    totalWageBox.addEventListener(t, function (e) { pressRelease(e, true); }, { passive: true });
  });
  ['pointercancel', 'touchcancel'].forEach(function (t) {
    totalWageBox.addEventListener(t, function (e) { pressRelease(e, false); }, { passive: true });
  });
  totalWageBox?.addEventListener('keydown', function (e) {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      openDetailDrawer();
    }
  });
  document.getElementById('detail-close')?.addEventListener('click', function (e) {
    e.stopPropagation();
    e.preventDefault();
    this.blur();
    closeDrawerPanel(detailOverlay);
  });
  document.getElementById('detail-x')?.addEventListener('click', function (e) {
    e.stopPropagation();
    e.preventDefault();
    closeDrawerPanel(detailOverlay);
  });

  const cycleDetailOverlay = document.getElementById('cycle-detail-overlay');
  document.getElementById('cycle-detail-close')?.addEventListener('click', function (e) {
    e.stopPropagation();
    e.preventDefault();
    this.blur();
    closeDrawerPanel(cycleDetailOverlay);
    enableBodyScroll();
  });
  document.getElementById('cycle-detail-x')?.addEventListener('click', function (e) {
    e.stopPropagation();
    e.preventDefault();
    closeDrawerPanel(cycleDetailOverlay);
    enableBodyScroll();
  });

  // 面包屑：点“本期详情”退回上一层抽屉（body 滚动锁保持不变）
  document.getElementById('cycle-crumb-back')?.addEventListener('click', function (e) {
    e.stopPropagation();
    e.preventDefault();
    closeDrawerPanel(cycleDetailOverlay);
    openDrawerPanel(detailOverlay);
    requestAnimationFrame(refreshBackTops);
  });

  // 分页：只换页，不动抽屉
  document.getElementById('cycle-detail-pager')?.addEventListener('click', function (e) {
    const btn = e.target.closest('.pg-btn');
    if (!btn || btn.disabled) return;
    e.stopPropagation();

    const pages = Math.max(1, Math.ceil(cycleDetailState.records.length / PAGE_SIZE));
    const page = parseInt(btn.dataset.page, 10);
    if (!isFinite(page) || page < 1 || page > pages || page === cycleDetailState.page) return;

    cycleDetailState.page = page;
    renderCycleDetailPage();

    const body = document.getElementById('cycle-detail-body');
    if (body) body.scrollTop = 0;
    refreshBackTops();
  });

  // 两个抽屉里的“回到顶部”（滚动超过 100px 才浮现）
  setupBackTop('detail-backtop', 'detail-body');
  setupBackTop('cycle-detail-backtop', 'cycle-detail-body');

  // 进度卡片：默认只显示居中标题，点击展开环形进度，再点收起
  document.querySelectorAll('.progress-window').forEach(win => {
    win.addEventListener('click', function (e) {
      win.classList.toggle('expanded');
    });
  });

  // ========== 显示模式切换：浅色 / 深色 / 跟随系统 ==========
  (function initThemeSwitcher() {
    const switcher = document.getElementById('theme-switcher');
    const toggleBtn = document.getElementById('theme-toggle');
    const menu = document.getElementById('theme-menu');
    if (!switcher || !toggleBtn || !menu) return;

    const STORAGE_KEY = 'theme-mode-v2'; // 换键：默认浅色后旧版记忆失效，首次统一浅色
    const modes = ['light', 'dark', 'auto'];
    const mql = window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;
    let mode = 'light'; // 没选过时默认浅色，只有用户主动选“跟随系统”才跟系统走
    let menuOpen = false;

    try {
      const saved = localStorage.getItem(STORAGE_KEY);
      if (modes.indexOf(saved) !== -1) mode = saved;
    } catch (e) {}

    // auto 时按系统偏好决定实际深浅，其余直接用选项值
    function resolveMode(m) {
      if (m === 'light' || m === 'dark') return m;
      return (mql && mql.matches) ? 'dark' : 'light';
    }

    function applyTheme(m, persist) {
      const effective = resolveMode(m);
      document.documentElement.setAttribute('data-theme', effective);
      document.documentElement.style.colorScheme = effective;
      const meta = document.getElementById('theme-color-meta');
      if (meta) meta.setAttribute('content', effective === 'dark' ? '#0f1219' : '#fff8fc');

      modes.forEach(function (k) {
        const icon = document.getElementById('theme-icon-' + k);
        if (icon) icon.style.display = (k === m) ? '' : 'none';
        const opt = menu.querySelector('.theme-option[data-mode="' + k + '"]');
        if (opt) {
          const active = (k === m);
          opt.classList.toggle('active', active);
          opt.setAttribute('aria-checked', active ? 'true' : 'false');
        }
      });

      toggleBtn.setAttribute('aria-label', m === 'light' ? '浅色模式' : (m === 'dark' ? '深色模式' : '跟随系统'));

      mode = m;
      if (persist) {
        try { localStorage.setItem(STORAGE_KEY, m); } catch (e) {}
      }
    }

    function openMenu() {
      menuOpen = true;
      menu.classList.remove('hidden');
      toggleBtn.setAttribute('aria-expanded', 'true');
    }

    function closeMenu() {
      if (!menuOpen) return;
      menuOpen = false;
      menu.classList.add('hidden');
      toggleBtn.setAttribute('aria-expanded', 'false');
    }

    // 首次进入时按保存的模式（或系统）落一次，修正预加载脚本可能没覆盖到的情况
    applyTheme(mode, false);

    toggleBtn.addEventListener('click', function (e) {
      e.stopPropagation();
      if (menuOpen) closeMenu(); else openMenu();
    });

    menu.addEventListener('click', function (e) {
      const opt = e.target.closest ? e.target.closest('.theme-option') : null;
      if (!opt) return;
      e.stopPropagation();
      applyTheme(opt.dataset.mode, true);
      closeMenu();
    });

    // 点菜单以外的任意区域关闭菜单
    document.addEventListener('pointerdown', function (e) {
      if (!menuOpen) return;
      if (e.target.closest && e.target.closest('#theme-switcher')) return;
      closeMenu();
    }, true);

    // 选“跟随系统”时，系统深浅色变化要实时跟上
    if (mql) {
      const onSystemThemeChange = function () {
        if (mode === 'auto') applyTheme('auto', false);
      };
      if (mql.addEventListener) mql.addEventListener('change', onSystemThemeChange);
      else if (mql.addListener) mql.addListener(onSystemThemeChange);
    }
  })();

  const cycleTotalOverlay = document.getElementById('cycle-total-overlay');
  document.getElementById('cycle-total-close')?.addEventListener('click', function (e) {
    e.stopPropagation();
    e.preventDefault();
    this.blur();
    cycleTotalOverlay?.classList.remove('show');
    enableBodyScroll();
  });

  // 遮罩点击关闭 + 移动端滚动修复
  document.querySelectorAll('.modal-overlay').forEach(overlay => {
    overlay.addEventListener('click', function(e) {
      if (e.target === this) {
        if (this.classList.contains('drawer-overlay')) {
          // iOS 抬手后补发的那次 click 落在刚刚出现的遮罩上，会把抽屉立刻关掉（表现为点了没反应）
          if (Date.now() - lastDrawerOpenAt < 450) return;
          closeDrawerPanel(this);
        } else {
          this.classList.remove('show');
        }
        enableBodyScroll();
      }
    });
    overlay.addEventListener('touchmove', function(e) {
      if (e.target === this) e.preventDefault();
    }, { passive: false });
  });

  // 刷新按钮
  document.getElementById('refresh-data-btn')?.addEventListener('click', async function (e) {
    e.stopPropagation();
    e.preventDefault();
    this.blur();

    // 全流程锁：刷新中（含动画）禁止重复点击
    if (isRefreshing || isLoading) return;
    isRefreshing = true;

    const wageBox = document.querySelector('.total-wage-box');
    const refreshBtn = this;
    const wageNumEl = document.getElementById('total-wage-num');

    try {
      // 1. 进入加载状态：工资卡片显示加载遮罩
      wageBox?.classList.add('loading');
      refreshBtn.classList.add('spinning');

      // 2. 等待两个进度条全部归0完成
      await Promise.all([
        animateProgress(0, PROGRESS_RESET_DURATION),
        animateMiniProgress(0, PROGRESS_RESET_DURATION)
      ]);

      // 3. 加载最新数据
      const data = await loadData(0, false, false, false);
      if (!data) {
        showAlert({ theme:'error', title:'数据加载失败', description:'请检查网络后点击刷新按钮重试' });
        return;
      }

      // 4. 渲染日历、列表、详情统计（不更新主卡片工资数字）
      renderData(data);
      renderUserCalendar();
      renderAdminCalendar();
      renderTotalAndStat(false);

      // 5. 计算目标进度和最终工资（和主页面统计逻辑完全统一）
      // 5. 计算目标进度和最终工资（和表格明细逻辑完全一致）
      const { cycleStart, cycleEnd } = getCycleRange();
      const startStr = formatDate(cycleStart);
      const endStr = formatDate(cycleEnd);
      let totalWage = 0;

      allBillList.forEach(item => {
        const d = item.get('date') || '';
        if (d < startStr || d > endStr) return;
        if (item.get('shift') === '休息') return;
        totalWage += safeNum(item.get('money')) + safeNum(item.get('allowance'));
      });

      const targetProgress = calcWagePercent(round2(totalWage));
      const targetMiniProgress = calculateCycleProgress();

      // 6. 进度条从0增长到目标值，同时数字滚动（并行，时长同步）
      animateWageNumber(round2(totalWage), PROGRESS_DURATION);
      await Promise.all([
        animateProgress(targetProgress),
        animateMiniProgress(targetMiniProgress)
      ]);

      // 7. 同步周期文本 + 弹出成功提示
      const { cycleStart: curStart, cycleEnd: curEnd } = getCycleRange();
const cycleEl = document.getElementById('current-cycle');
if (cycleEl) cycleEl.innerText = `${formatDate(curStart)}~${formatDate(curEnd)}`;
showAlert({ theme:'success', title:'刷新成功', description:'已同步最新数据' });

    } catch (err) {
      showAlert({ theme:'error', title:'刷新失败', description: (err && err.message) || '网络异常，请稍后重试' });
      console.error('刷新异常：', err);
    } finally {
      // 统一清理所有状态，确保锁一定释放
      wageBox?.classList.remove('loading');
      refreshBtn.classList.remove('spinning');
      isRefreshing = false;
    }
  });

  // 初始化登录状态
const isAdmin = localStorage.getItem('isAdminLoggedIn') === 'true';
const today = new Date();
const todayStr = formatDate(today);
// 强制对齐【计薪周期】，无数据也会显示新周期日历
const currentCycle = getCycleRange(today);
selectedDate = todayStr;
// 用周期起始日期的年月作为日历基准，而非单纯今天的年月
currentYear = currentCycle.cycleStart.getFullYear();
currentMonth = currentCycle.cycleStart.getMonth();

// 先把正确的计薪周期写进卡片，避免数据加载失败时还显示 HTML 里写死的旧周期
const initialCycleEl = document.getElementById('current-cycle');
if (initialCycleEl) {
  initialCycleEl.innerText = `${formatDate(currentCycle.cycleStart)}~${formatDate(currentCycle.cycleEnd)}`;
}

// 水面波动循环（手机跟陀螺仪、电脑跟鼠标）
initWaterLayers();

if (isAdmin) {
  document.body.classList.add('admin-active');
  userView?.classList.add('hidden');
  adminView?.classList.remove('hidden');
  adminEntrance?.classList.add('hidden');
  const dateInput = document.getElementById('record-date');
  if (dateInput) dateInput.value = todayStr;

  // 新增：管理员登录强制刷新为当前计薪周期
  const loginCycle = getCycleRange(new Date());
  currentYear = loginCycle.cycleStart.getFullYear();
  currentMonth = loginCycle.cycleStart.getMonth();

  renderUserCalendar();
  renderAdminCalendar();
  loadData(0, true, false, true);
  showAlert({ theme:'success', title:'欢迎回来，管理员' });
} else {
  document.body.classList.remove('admin-active');
  userView?.classList.remove('hidden');
  adminView?.classList.add('hidden');
  adminEntrance?.classList.remove('hidden');
  loadData(0, true, false, true).then(() => {
    renderUserCalendar();
    // 主动更新用户页悬赏金卡片的周期文本（不依赖日历渲染）
    const { cycleStart, cycleEnd } = getCycleRange();
    const cycleText = `${formatDate(cycleStart)}~${formatDate(cycleEnd)}`;
    const currentCycleEl = document.getElementById('current-cycle');
    if (currentCycleEl) currentCycleEl.innerText = cycleText;
    initTopMiniCards();
  });
}
// ========== 日历 上一月 / 下一月 切换按钮 ==========
// 修正为 HTML 实际 ID
const prevMonthBtn = document.getElementById('admin-prev-month-btn');
const nextMonthBtn = document.getElementById('admin-next-month-btn');

function changeMonth(offset) {
  currentMonth += offset;
  // 跨年处理
  while (currentMonth < 0) {
    currentMonth += 12;
    currentYear -= 1;
  }
  while (currentMonth > 11) {
    currentMonth -= 12;
    currentYear += 1;
  }
  // 切换月份后，自动对齐对应周期
  const tempDate = new Date(currentYear, currentMonth, 26);
  const targetCycle = getCycleRange(tempDate);
  currentYear = targetCycle.cycleStart.getFullYear();
  currentMonth = targetCycle.cycleStart.getMonth();

  renderUserCalendar();
  renderAdminCalendar();
  renderTotalAndStat();
  initTopMiniCards();
}

(function () {
  initTopMiniCards();

  prevMonthBtn?.addEventListener('click', function (e) {
    e.preventDefault();
    this.blur();
    changeMonth(-1);
  });

  nextMonthBtn?.addEventListener('click', function (e) {
    e.preventDefault();
    this.blur();
    changeMonth(1);
  });

  initTimeSelect();
  initCustomSelects();   // 班次 / 上下班时间下拉换成圆角自定义样式（原生 select 仍作为数据源）

  const cancelBtn = document.getElementById('cancel-edit-btn');
  if (cancelBtn) {
    cancelBtn.style.display = 'none';
  }
})();
});


/* ============================================================
   以下为管理页「数据导出」模块（原 export-tool.js）
   已合并进本文件：同一作用域内运行，仍然只依赖全局 DB，行为不变。
   ============================================================ */

/* ============================================================
   管理页「数据导出」模块
   - 底部胶囊导航：记录管理 / 数据导出
   - 导出视图：筛选、统计、明细预览、下载 Excel / CSV
   - 只在管理员页面内运行，普通用户页不受影响
   ============================================================ */
(function () {
  'use strict';

  var root = document.getElementById('admin-export-view');
  var nav = document.getElementById('admin-bottom-nav');
  var recordView = document.getElementById('admin-record-view');
  var overviewView = document.getElementById('admin-overview-view');
  var adminView = document.getElementById('admin-view');
  if (!root || !nav || !recordView || !overviewView || !adminView) return;

  /* ============================================================
     一、配置与常量
     ============================================================ */
  var CFG = {
    appId: typeof LC_APP_ID !== 'undefined' ? LC_APP_ID : 'PkkbpTxYiRWgHbA8h0noWSwh-gzGzoHsz',
    appKey: typeof LC_APP_KEY !== 'undefined' ? LC_APP_KEY : 'suQbFb5BnNKjjSIEPlxfr7BW',
    serverURL: typeof LC_SERVER !== 'undefined' ? LC_SERVER : 'https://pkkbptxy.lc-cn-n1-shared.com'
  };

  var PAGE_SIZE = 20;
  var WEEK = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
  var SHIFT_ORDER = ['早班', '中班', '晚班', '拼班', '休息'];
  var QUICK = [
    ['all', '全部'],
    ['cycle', '本计薪周期'],
    ['prev', '上个周期'],
    ['30', '近 30 天'],
    ['year', '本年']
  ];

  var DETAIL_HEADER = ['日期', '星期', '班次', '上班', '下班', '第二段上班', '第二段下班',
    '饭点开始', '饭点结束', '有效工时', '基本工资', '加班补贴', '合计', '备注'];

  var state = {
    all: [],
    filtered: [],
    page: 1,
    sortDir: 'desc',
    quick: 'cycle',
    shifts: [],
    keyword: '',
    loading: false,
    error: null,
    loaded: false
  };

  /* ============================================================
     二、通用工具
     ============================================================ */
  function $(id) { return document.getElementById(id); }

  function safeNum(v) {
    var n = Number(v);
    return isNaN(n) ? 0 : n;
  }

  /* 计薪口径与主脚本保持一致：试用期 2700、转正 2900，月标准工时 208 */
  var BASE_SALARY = 2900;
  var TRIAL_SALARY = 2700;
  var TRIAL_END_DATE = '2026-05-31';
  var MONTH_HOURS = 208;

  function hourlyRate(dateStr) {
    var base = (String(dateStr || '').slice(0, 10) <= TRIAL_END_DATE) ? TRIAL_SALARY : BASE_SALARY;
    return base / MONTH_HOURS;
  }

  function round3(n) { return Math.round((safeNum(n) + Number.EPSILON) * 1000) / 1000; }


  function round2(n) {
    return Math.round((safeNum(n) + Number.EPSILON) * 100) / 100;
  }

  function escapeHtml(s) {
    return String(s === null || s === undefined ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function pad2(n) { return String(n).padStart(2, '0'); }

  function formatDate(d) {
    return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
  }

  function weekdayOf(dateStr) {
    if (!dateStr) return '';
    var p = String(dateStr).split('-');
    var d = new Date(Number(p[0]), Number(p[1]) - 1, Number(p[2]));
    if (isNaN(d.getTime())) return '';
    return WEEK[d.getDay()];
  }

    function hourOf(t) {
    if (!t) return null;
    var h = parseInt(String(t).split(':')[0], 10);
    return isNaN(h) ? null : h;
  }

  function minOf(t) {
    if (!t) return null;
    var p = String(t).split(':');
    var h = Number(p[0]);
    var m = Number(p[1] || 0);
    if (isNaN(h)) return null;
    return h * 60 + (isNaN(m) ? 0 : m);
  }

  function fmtHours(n) {
    var v = safeNum(n);
    if (Math.abs(v - Math.round(v)) < 1e-9) return String(Math.round(v));
    return String(Math.round(v * 100) / 100);
  }

  function notify(theme, title, description) {
    if (typeof showAlert === 'function') {
      showAlert({ theme: theme, title: title, description: description || '' });
    }
  }

  /* 工时算法：与主页面 calcRecordHours 完全一致
     工作时长 − 饭点与实际工作时段的重叠部分（拼班中场休息里吃饭不重复扣） */
  function calcHours(r) {
    if (!r || r.shift === '休息') return 0;
    var segs = [];
    var push = function (s, e) {
      var a = minOf(s);
      var b = minOf(e);
      if (a !== null && b !== null && b > a) segs.push([a, b]);
    };
    push(r.shiftStart, r.shiftEnd);
    if (r.shift === '拼班') push(r.shiftStart2, r.shiftEnd2);
    var worked = 0;
    segs.forEach(function (s) { worked += s[1] - s[0]; });
    var meal = 0;
    var ms = minOf(r.mealStart);
    if (ms !== null) {
      var meRaw = minOf(r.mealEnd);
      var me = meRaw === null ? ms + 60 : meRaw;
      if (me > ms) {
        segs.forEach(function (s) { meal += Math.max(0, Math.min(s[1], me) - Math.max(s[0], ms)); });
      }
    }
    return Math.max(0, (worked - meal) / 60);
  }


  function cycleRange(now) {
    var start, end;
    if (now.getDate() >= 26) {
      start = new Date(now.getFullYear(), now.getMonth(), 26);
      end = new Date(now.getFullYear(), now.getMonth() + 1, 25);
    } else {
      start = new Date(now.getFullYear(), now.getMonth() - 1, 26);
      end = new Date(now.getFullYear(), now.getMonth(), 25);
    }
    return { start: start, end: end };
  }

  function rangeText(from, to) {
    if (from && to) return from + ' 至 ' + to;
    if (from) return from + ' 起';
    if (to) return '截至 ' + to;
    return '全部时间';
  }

  /* ============================================================
     三、视图骨架
     ============================================================ */
  function buildUI() {
    var quickChips = QUICK.map(function (q) {
      return '<button class="exp-chip' + (q[0] === state.quick ? ' active' : '') +
        '" type="button" data-quick="' + q[0] + '">' + q[1] + '</button>';
    }).join('');

    var shiftChips = '<button class="exp-chip active" type="button" data-shift="__all">全部</button>' +
      SHIFT_ORDER.map(function (s) {
        return '<button class="exp-chip" type="button" data-shift="' + s + '">' + s + '</button>';
      }).join('');

    root.innerHTML =
      '<div class="exp-head">' +
        '<div>' +
          '<h2 class="exp-title">数据导出</h2>' +
          '<p class="exp-sub" id="exp-sub">读取 LeanCloud 记录库，筛选后导出为 Excel / CSV 表格</p>' +
        '</div>' +
        '<div class="exp-head-side">' +
          '<span class="exp-status" id="exp-status" data-tip="当前读取：LeanCloud" data-tip-touch="1"><span class="exp-dot"></span><span id="exp-status-text">未连接</span></span>' +
          '<button class="exp-btn ghost" id="exp-refresh" type="button">刷新</button>' +
        '</div>' +
      '</div>' +

      '<section class="exp-card">' +
        '<div class="exp-card-head"><span class="exp-card-title">筛选范围</span>' +
          '<button class="exp-link muted" type="button" id="exp-reset">重置</button></div>' +
        '<div class="exp-field"><span class="exp-label">快捷范围</span>' +
          '<div class="exp-chips" id="exp-quick">' + quickChips + '</div></div>' +
        '<div class="exp-field"><span class="exp-label">起止日期</span>' +
          '<div class="exp-dates">' +
            '<input type="date" class="exp-input" id="exp-from" aria-label="开始日期">' +
            '<span class="exp-sep">至</span>' +
            '<input type="date" class="exp-input" id="exp-to" aria-label="结束日期">' +
          '</div></div>' +
        '<div class="exp-field"><span class="exp-label">班次</span>' +
          '<div class="exp-chips" id="exp-shifts">' + shiftChips + '</div></div>' +
        '<div class="exp-field"><span class="exp-label">备注关键词</span>' +
          '<input type="search" class="exp-input" id="exp-kw" placeholder="如：当当、京东、抖音"></div>' +
      '</section>' +

      '<section class="exp-card">' +
        '<div class="exp-card-head"><span class="exp-card-title">本次结果</span>' +
          '<span class="exp-card-meta" id="exp-range">全部时间</span></div>' +
        '<div class="exp-stats">' +
          '<div class="exp-stat"><span class="exp-stat-label">记录条数</span>' +
            '<span class="exp-stat-value" id="exp-records">0</span><span class="exp-stat-unit">条</span></div>' +
          '<div class="exp-stat"><span class="exp-stat-label">出勤天数</span>' +
            '<span class="exp-stat-value" id="exp-days">0</span><span class="exp-stat-unit">天</span></div>' +
          '<div class="exp-stat"><span class="exp-stat-label">有效工时</span>' +
            '<span class="exp-stat-value" id="exp-hours">0</span><span class="exp-stat-unit">小时</span></div>' +
          '<div class="exp-stat"><span class="exp-stat-label">基本工资</span>' +
            '<span class="exp-stat-value" id="exp-base">0.00</span><span class="exp-stat-unit">元</span></div>' +
          '<div class="exp-stat"><span class="exp-stat-label">加班补贴</span>' +
            '<span class="exp-stat-value" id="exp-allow">0.00</span><span class="exp-stat-unit">元</span></div>' +
          '<div class="exp-stat money"><span class="exp-stat-label">应发合计</span>' +
            '<span class="exp-stat-value" id="exp-total">0.00</span><span class="exp-stat-unit">元</span></div>' +
        '</div>' +
        '<div class="exp-actions">' +
          '<button class="exp-btn primary" id="exp-xlsx" type="button" disabled>下载 Excel</button>' +
          '<button class="exp-btn" id="exp-csv" type="button" disabled>下载 CSV</button>' +
        '</div>' +
        '<p class="exp-note">Excel 含「工资明细」与「汇总统计」两张工作表，可用 WPS / Office 直接打开。</p>' +
      '</section>' +

      '<section class="exp-card exp-card-span">' +
        '<div class="exp-card-head"><span class="exp-card-title">全部数据（JSON）</span>' +
          '<span class="exp-card-meta">备份 / 迁移</span></div>' +
        '<p class="exp-note">导出所选数据库的全部记录（不受上方筛选影响）。JSON 结构与导入脚本一致，可当完整备份用。</p>' +
        '<div class="exp-actions">' +
          '<button class="exp-btn primary" id="exp-json" type="button">导出全部数据（JSON）</button>' +
        '</div>' +
        '<p class="exp-note exp-note-dim" id="exp-json-hint">当前数据源：读取中…</p>' +
      '</section>' +

      '<section class="exp-card exp-card-table">' +
        '<div class="exp-card-head"><span class="exp-card-title">明细预览</span>' +
          '<div class="exp-head-tools"><span class="exp-card-meta" id="exp-match">0 条</span>' +
            '<button class="exp-link" type="button" id="exp-sort">日期 ' + (state.sortDir === 'asc' ? '升序' : '降序') + '</button></div></div>' +
        '<div class="exp-table-wrap">' +
          '<table class="exp-table"><thead><tr>' +
            '<th>日期</th><th>星期</th><th>班次</th><th>上班</th><th>下班</th>' +
            '<th class="num" title="有效工时（小时）">工时</th>' +
            '<th class="num" title="当日基本工资">基本</th>' +
            '<th class="num" title="加班补贴">补贴</th>' +
            '<th class="num" title="基本工资 + 加班补贴">合计</th><th>备注</th>' +
          '</tr></thead>' +
          '<tbody id="exp-rows"><tr><td colspan="10" class="exp-state"><strong>正在连接数据库</strong>稍候，正在读取记录</td></tr></tbody>' +
          '</table>' +
        '</div>' +
        '<p class="exp-table-hint">表格可左右滑动查看全部列</p>' +
        '<div class="exp-pager">' +
          '<span class="exp-pager-info" id="exp-pager-info">—</span>' +
          '<div class="exp-pager-btns" id="exp-pager-btns"></div>' +
        '</div>' +
      '</section>';
  }

  /* ============================================================
     四、读取数据
     ============================================================ */
  function ensureAV() {
    if (typeof AV === 'undefined') throw new Error('LeanCloud SDK 未加载');
    if (!AV.applicationId) {
      AV.init({ appId: CFG.appId, appKey: CFG.appKey, serverURL: CFG.serverURL });
    }
  }

  function mapBill(o) {
    return {
      date: o.get('date') || '',
      shift: o.get('shift') || '',
      shiftStart: o.get('shiftStart') || '',
      shiftEnd: o.get('shiftEnd') || '',
      shiftStart2: o.get('shiftStart2') || '',
      shiftEnd2: o.get('shiftEnd2') || '',
      mealStart: o.get('mealStart') || '',
      mealEnd: o.get('mealEnd') || '',
      money: safeNum(o.get('money')),
      allowance: safeNum(o.get('allowance')),
      title: o.get('title') || '',
      updatedAt: o.get('updatedAt') || null,
      weekday: '',
      hours: 0
    };
  }

  function fetchBills() {
    // 跟随页面顶部「数据库」下拉：从当前选中的数据源读取（全部 / 旧库 / 新库）
    if (typeof DB !== 'undefined' && DB && typeof DB.readRecords === 'function') {
      return DB.readRecords().then(function (list) {
        return (list || []).map(mapBill);
      });
    }
    // 兜底：没有数据源切换层时，沿用原来的旧库分页读取
    var out = [];
    var skip = 0;

    function nextBatch(resolve, reject, attempt) {
      var q = new AV.Query('Bill');
      q.ascending('createdAt');
      q.limit(1000);
      q.skip(skip);
      q.find().then(function (res) {
        for (var i = 0; i < res.length; i++) out.push(mapBill(res[i]));
        if (res.length < 1000) { resolve(out); return; }
        skip += 1000;
        if (skip >= 10000) { resolve(out); return; }
        nextBatch(resolve, reject, attempt);
      }).catch(function (err) {
        if (attempt >= 2) { reject(err); return; }
        setTimeout(function () { nextBatch(resolve, reject, attempt + 1); }, 600 * (attempt + 1));
      });
    }

    return new Promise(function (resolve, reject) {
      nextBatch(resolve, reject, 0);
    });
  }

  // 当前实际读取的库名（手动指定优先，否则跟随顶部数据源）
  function readNameNow() {
    try {
      if (typeof DB !== 'undefined' && DB) {
        if (typeof DB.readLabel === 'function') return DB.readLabel();
        if (typeof DB.sourceLabel === 'function') return DB.sourceLabel();
      }
    } catch (e) { /* 用下面的兜底 */ }
    return 'LeanCloud';
  }

  function setStatus(kind, text) {
    var chip = $('exp-status');
    if (!chip) return;
    chip.className = 'exp-status' + (kind ? ' ' + kind : '');
    $('exp-status-text').textContent = text;
    // 悬浮气泡显示当前读取的库；副标题也跟着换，避免写着“读取 LeanCloud”却在读新库
    var name = readNameNow();
    chip.setAttribute('data-tip', '当前读取：' + name);
    var sub = $('exp-sub');
    if (sub) sub.textContent = '读取 ' + name + '，筛选后导出为 Excel / CSV 表格';
  }

  function loadData() {
    if (state.loading) return Promise.resolve();
    state.loading = true;
    state.error = null;
    setStatus('connecting', '读取中');
    renderExportButtons();
    renderTable();

    return fetchBills().then(function (list) {
      list.forEach(function (r) {
        r.weekday = weekdayOf(r.date);
        r.hours = calcHours(r);
        // 基本工资统一由「工时 × 当期时薪」推导（试用期 2700 / 转正 2900），和主页面同源
        // 保留 6 位精度，周期合计才与工资表逐分对齐
        r.money = Math.round(r.hours * hourlyRate(r.date) * 1e6) / 1e6;
      });
      state.all = list;
      state.loaded = true;
      state.loading = false;
      setStatus('ok', '已连接 · ' + list.length + ' 条');
      applyFilters();
      renderOverview();
      notify('success', '已读取 ' + list.length + ' 条记录', '');
    }).catch(function (err) {
      state.loaded = false;
      state.loading = false;
      state.all = [];
      state.filtered = [];
      state.error = err;
      setStatus('fail', '连接失败');
      renderAll();
      renderOverview();
      notify('error', '数据读取失败', '请检查网络，或确认页面是通过 http 访问（本地文件会被浏览器拦截）');
    }).then(function () {
      state.loading = false;
      renderExportButtons();
      renderJsonHint();
    });
  }

  /* ============================================================
     五、筛选、排序、统计
     ============================================================ */
  function applyFilters() {
    var from = $('exp-from') ? $('exp-from').value : '';
    var to = $('exp-to') ? $('exp-to').value : '';
    var kw = state.keyword.trim().toLowerCase();
    var shifts = state.shifts;

    state.filtered = state.all.filter(function (r) {
      if (from && r.date < from) return false;
      if (to && r.date > to) return false;
      if (shifts.length && shifts.indexOf(r.shift) === -1) return false;
      if (kw) {
        var hay = (r.title + ' ' + r.shift).toLowerCase();
        if (hay.indexOf(kw) === -1) return false;
      }
      return true;
    });

    state.filtered.sort(function (a, b) {
      var d = String(a.date).localeCompare(String(b.date));
      if (d !== 0) return state.sortDir === 'asc' ? d : -d;
      return String(a.updatedAt || '').localeCompare(String(b.updatedAt || ''));
    });

    state.page = 1;
    renderAll();
  }

  function summarize(list) {
    var hours = 0, base = 0, allow = 0, days = 0;
    list.forEach(function (r) {
      if (r.shift === '休息') return;
      days += 1;
      hours += r.hours;
      base += r.money;
      allow += r.allowance;
    });
    return {
      records: list.length,
      days: days,
      hours: hours,
      base: base,
      allow: allow,
      total: base + allow
    };
  }

  /* ============================================================
     六、渲染
     ============================================================ */
  function renderAll() {
    renderSummary();
    renderTable();
    renderPager();
    renderExportButtons();
  }

  /* 数字滚动：统计值从 0 数到目标，给筛选 / 刷新一个可见的反馈 */
  var expRAF = {};
  function expCountNum(el, target, fmt, fromZero) {
    if (!el) return;
    var key = el.id || 'x';
    if (expRAF[key]) { cancelAnimationFrame(expRAF[key]); expRAF[key] = 0; }
    var reduce = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    var cur = fromZero ? 0 : parseFloat(String(el.textContent).replace(/[^0-9.\-]/g, ''));
    if (!isFinite(cur)) cur = 0;
    if (reduce || Math.abs(cur - target) < 1e-6) { el.textContent = fmt(target); return; }
    var start = 0;
    var dur = 560;
    function frame(ts) {
      if (!start) start = ts;
      var p = Math.min((ts - start) / dur, 1);
      var e = 1 - Math.pow(1 - p, 3);
      el.textContent = fmt(cur + (target - cur) * e);
      if (p < 1) {
        expRAF[key] = requestAnimationFrame(frame);
      } else {
        expRAF[key] = 0;
        el.textContent = fmt(target);
      }
    }
    expRAF[key] = requestAnimationFrame(frame);
  }

  function renderSummary(fromZero) {
    var s = summarize(state.filtered);
    var intFmt = function (v) { return String(Math.round(v)); };
    var moneyFmt = function (v) { return v.toFixed(2); };
    expCountNum($('exp-records'), s.records, intFmt, fromZero);
    expCountNum($('exp-days'), s.days, intFmt, fromZero);
    expCountNum($('exp-hours'), s.hours, fmtHours, fromZero);
    expCountNum($('exp-base'), s.base, moneyFmt, fromZero);
    expCountNum($('exp-allow'), s.allow, moneyFmt, fromZero);
    expCountNum($('exp-total'), round2(s.total), moneyFmt, fromZero);
    $('exp-match').textContent = s.records + ' 条';
    $('exp-range').textContent = rangeText(
      $('exp-from') ? $('exp-from').value : '',
      $('exp-to') ? $('exp-to').value : ''
    );
  }

  function stateRow(title, hint) {
    return '<tr><td colspan="10" class="exp-state"><strong>' + escapeHtml(title) + '</strong>' +
      (hint ? escapeHtml(hint) : '') + '</td></tr>';
  }

  function renderTable() {
    var body = $('exp-rows');
    if (!body) return;

    if (state.loading && !state.loaded) {
      body.innerHTML = stateRow('正在读取数据库', '首次加载需要几秒，请稍候');
      return;
    }
    if (state.error) {
      body.innerHTML = stateRow('没能连上数据库', '请确认网络正常，且页面通过 http 打开；然后点右上角「刷新」重试');
      return;
    }
    if (!state.filtered.length) {
      body.innerHTML = stateRow('这个范围内没有记录', '把日期范围放宽，或点「重置」查看全部数据');
      return;
    }

    var start = (state.page - 1) * PAGE_SIZE;
    var rows = state.filtered.slice(start, start + PAGE_SIZE);

    body.innerHTML = rows.map(function (r) {
      var isRest = r.shift === '休息';
      return '<tr>' +
        '<td>' + escapeHtml(r.date || '—') + '</td>' +
        '<td>' + escapeHtml(r.weekday) + '</td>' +
        '<td><span class="exp-badge' + (isRest ? ' rest' : '') + '">' + escapeHtml(r.shift || '未填') + '</span></td>' +
        '<td><span class="exp-t-start">' + escapeHtml(isRest ? '—' : (r.shiftStart || '—')) + '</span>' +
          '<span class="exp-t-range">' + escapeHtml(isRest ? '—' : ((r.shiftStart || '—') + ' – ' + (r.shiftEnd || '—'))) + '</span></td>' +
        '<td class="exp-t-end">' + escapeHtml(isRest ? '—' : (r.shiftEnd || '—')) + '</td>' +
        '<td class="num">' + fmtHours(r.hours) + '</td>' +
        '<td class="num">' + r.money.toFixed(2) + '</td>' +
        '<td class="num">' + r.allowance.toFixed(2) + '</td>' +
        '<td class="num exp-money-cell">' + (r.money + r.allowance).toFixed(2) + '</td>' +
        '<td class="remark">' + escapeHtml(r.title || '') + '</td>' +
        '</tr>';
    }).join('');

    /* 新数据逐行淡入，最多错峰到 260ms，避免长列表显得慢 */
    var trs = body.querySelectorAll('tr');
    for (var i = 0; i < trs.length; i++) {
      trs[i].style.animationDelay = Math.min(i * 16, 260) + 'ms';
    }
  }

  function renderPager() {
    var total = state.filtered.length;
    var pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
    if (state.page > pages) state.page = pages;

    $('exp-pager-info').textContent = total
      ? '第 ' + ((state.page - 1) * PAGE_SIZE + 1) + ' - ' + Math.min(state.page * PAGE_SIZE, total) + ' 条，共 ' + total + ' 条'
      : '共 0 条';

    var page = state.page;
    var html = '';
    html += '<button class="exp-page-btn" data-page="' + (page - 1) + '"' + (page <= 1 ? ' disabled' : '') + '>上一页</button>';

    var nums = [];
    var from = Math.max(1, page - 2);
    var to = Math.min(pages, page + 2);
    if (from > 1) nums.push(1);
    if (from > 2) nums.push('...');
    for (var i = from; i <= to; i++) nums.push(i);
    if (to < pages - 1) nums.push('...');
    if (to < pages) nums.push(pages);

    nums.forEach(function (n) {
      if (n === '...') {
        html += '<span class="exp-pager-info">…</span>';
      } else {
        html += '<button class="exp-page-btn' + (n === page ? ' current' : '') +
          '" data-page="' + n + '">' + n + '</button>';
      }
    });

    html += '<button class="exp-page-btn" data-page="' + (page + 1) + '"' + (page >= pages ? ' disabled' : '') + '>下一页</button>';
    $('exp-pager-btns').innerHTML = html;
  }

  function renderExportButtons() {
    var disabled = state.loading || !state.filtered.length;
    $('exp-xlsx').disabled = disabled;
    $('exp-csv').disabled = disabled;
  }

  /* ============================================================
     七、交互
     ============================================================ */
  function setQuick(key) {
    var today = new Date();
    var from = '', to = '';
    if (key === 'all') {
      from = ''; to = '';
    } else if (key === 'cycle') {
      var c = cycleRange(today);
      from = formatDate(c.start); to = formatDate(c.end);
    } else if (key === 'prev') {
      var c0 = cycleRange(today);
      var d = new Date(c0.start);
      d.setDate(d.getDate() - 1);
      var c1 = cycleRange(d);
      from = formatDate(c1.start); to = formatDate(c1.end);
    } else if (key === '30') {
      var s = new Date(today);
      s.setDate(s.getDate() - 29);
      from = formatDate(s); to = formatDate(today);
    } else if (key === 'year') {
      from = today.getFullYear() + '-01-01';
      to = today.getFullYear() + '-12-31';
    }

    $('exp-from').value = from;
    $('exp-to').value = to;
    state.quick = key;
    markQuick();
    applyFilters();
  }

  function markQuick() {
    Array.prototype.forEach.call($('exp-quick').children, function (btn) {
      btn.classList.toggle('active', btn.getAttribute('data-quick') === state.quick);
    });
  }

  function markShifts() {
    Array.prototype.forEach.call($('exp-shifts').children, function (btn) {
      var v = btn.getAttribute('data-shift');
      if (v === '__all') btn.classList.toggle('active', state.shifts.length === 0);
      else btn.classList.toggle('active', state.shifts.indexOf(v) !== -1);
    });
  }

  /* 默认筛选：本计薪周期 + 日期降序（最新在前） */
  function initDefaults() {
    var c = cycleRange(new Date());
    $('exp-from').value = formatDate(c.start);
    $('exp-to').value = formatDate(c.end);
    state.quick = 'cycle';
    state.sortDir = 'desc';
    state.page = 1;
    markQuick();
    $('exp-sort').textContent = '日期 降序';
    $('exp-range').textContent = formatDate(c.start) + ' 至 ' + formatDate(c.end);
  }

  function bindUI() {
    $('exp-quick').addEventListener('click', function (e) {
      var btn = e.target.closest('[data-quick]');
      if (!btn) return;
      setQuick(btn.getAttribute('data-quick'));
    });

    $('exp-shifts').addEventListener('click', function (e) {
      var btn = e.target.closest('[data-shift]');
      if (!btn) return;
      var v = btn.getAttribute('data-shift');
      if (v === '__all') {
        state.shifts = [];
      } else {
        var idx = state.shifts.indexOf(v);
        if (idx === -1) state.shifts.push(v);
        else state.shifts.splice(idx, 1);
      }
      markShifts();
      applyFilters();
    });

    $('exp-from').addEventListener('change', function () {
      if (this.value && $('exp-to').value && this.value > $('exp-to').value) {
        $('exp-to').value = this.value;
      }
      state.quick = '';
      markQuick();
      applyFilters();
    });

    $('exp-to').addEventListener('change', function () {
      if (this.value && $('exp-from').value && this.value < $('exp-from').value) {
        $('exp-from').value = this.value;
      }
      state.quick = '';
      markQuick();
      applyFilters();
    });

    var kwTimer = null;
    $('exp-kw').addEventListener('input', function () {
      var v = this.value;
      clearTimeout(kwTimer);
      kwTimer = setTimeout(function () {
        state.keyword = v;
        applyFilters();
      }, 220);
    });

    $('exp-reset').addEventListener('click', function () {
      $('exp-kw').value = '';
      state.keyword = '';
      state.shifts = [];
      markShifts();
      initDefaults();
      applyFilters();
    });

    $('exp-sort').addEventListener('click', function () {
      state.sortDir = state.sortDir === 'asc' ? 'desc' : 'asc';
      this.textContent = state.sortDir === 'asc' ? '日期 升序' : '日期 降序';
      applyFilters();
    });

    $('exp-pager-btns').addEventListener('click', function (e) {
      var btn = e.target.closest('[data-page]');
      if (!btn || btn.disabled) return;
      var p = Number(btn.getAttribute('data-page'));
      var pages = Math.max(1, Math.ceil(state.filtered.length / PAGE_SIZE));
      if (p < 1 || p > pages || p === state.page) return;
      state.page = p;
      renderTable();
      renderPager();
    });

    $('exp-refresh').addEventListener('click', function () {
      if (state.loading) return;
      state.loaded = false;
      this.disabled = true;
      var self = this;
      loadData().then(function () { self.disabled = false; });
    });

    $('exp-xlsx').addEventListener('click', function () {
      try {
        var blob = buildWorkbookBlob();
        downloadBlob(blob, fileName('xlsx'));
        notify('success', '已开始下载 Excel', state.filtered.length + ' 条记录');
      } catch (err) {
        notify('error', '导出失败', (err && err.message) || '未知错误');
      }
    });

    $('exp-csv').addEventListener('click', function () {
      try {
        downloadBlob(buildCsvBlob(), fileName('csv'));
        notify('success', '已开始下载 CSV', state.filtered.length + ' 条记录');
      } catch (err) {
        notify('error', '导出失败', (err && err.message) || '未知错误');
      }
    });

    // 导出全部数据（JSON）：两个库并存时会先问导出哪个库
    $('exp-json').addEventListener('click', exportAllJson);
  }

  /* ============================================================
     八、底部导航切换
     ============================================================ */
  function playViewEnter(el) {
    el.classList.remove('admin-view-enter');
    // 强制回流，保证每次切换都能重新播放进入动画
    void el.offsetWidth;
    el.classList.add('admin-view-enter');
    // 动画结束立刻摘掉类，避免任何残留状态影响布局
    el.onanimationend = function (e) {
      if (e.target !== el) return;
      el.classList.remove('admin-view-enter');
      el.onanimationend = null;
    };
  }

  /* 底部高亮块按当前按钮实测定位（三个标签宽度不同也能对齐） */
  var thumbInited = false;

  function syncThumb(instant) {
    var btn = nav.querySelector('.tab-btn.active');
    if (!btn) return;
    var navRect = nav.getBoundingClientRect();
    if (!navRect.width) return;
    var rect = btn.getBoundingClientRect();
    var pad = 6;
    var x = rect.left - navRect.left - pad;
    var w = rect.width;

    nav.style.setProperty('--thumb-x', x.toFixed(1) + 'px');
    nav.style.setProperty('--thumb-w', w.toFixed(1) + 'px');

    if (instant || !thumbInited) {
      nav.classList.remove('thumb-ready');
      void nav.offsetWidth;
      nav.classList.add('thumb-ready');
      thumbInited = true;
    }
  }

  function scheduleThumb(instant) {
    if (adminView.classList.contains('hidden')) return;
    syncThumb(instant);
    requestAnimationFrame(function () {
      if (!adminView.classList.contains('hidden')) syncThumb(instant);
    });
    setTimeout(function () {
      if (!adminView.classList.contains('hidden')) syncThumb(true);
    }, 240);
  }

  function switchTab(tab) {
    var map = {
      record: recordView,
      export: root,
      overview: overviewView
    };
    var showing = map[tab] || recordView;
    var changed = showing.classList.contains('hidden');

    if (changed) {
      Object.keys(map).forEach(function (k) {
        if (map[k] && map[k] !== showing) map[k].classList.add('hidden');
      });
      showing.classList.remove('hidden');
      playViewEnter(showing);
    }

    nav.setAttribute('data-active', tab);
    // 概览页整页铺开，靠这个属性放宽 #admin-view 的宽度；记录页 / 导出页保持原窄版
    adminView.setAttribute('data-tab', tab);

    Array.prototype.forEach.call(nav.querySelectorAll('[data-admin-tab]'), function (btn) {
      var on = btn.getAttribute('data-admin-tab') === tab;
      btn.classList.toggle('active', on);
      btn.setAttribute('aria-selected', on ? 'true' : 'false');
    });

    // 选中项展开文字、其余收起，这里重新量一次位置让高亮块跟过去
    scheduleThumb(false);
    ovTipHide();

    if (tab === 'export' && !state.loaded && !state.loading) loadData();
    if (tab === 'export') renderJsonHint();
    if (tab === 'overview') {
      if (!state.loaded && !state.loading) loadData();
      renderOverview();
    }

    window.scrollTo({ top: 0, behavior: 'auto' });
  }

  function bindNav() {
    nav.addEventListener('click', function (e) {
      var btn = e.target.closest('[data-admin-tab]');
      if (!btn) return;
      switchTab(btn.getAttribute('data-admin-tab'));
    });

    var wasHidden = adminView.classList.contains('hidden');
    var observer = new MutationObserver(function () {
      var nowHidden = adminView.classList.contains('hidden');
      if (wasHidden && !nowHidden) switchTab('record');
      wasHidden = nowHidden;
    });
    observer.observe(adminView, { attributes: true, attributeFilter: ['class'] });

    window.addEventListener('resize', function () {
      if (adminView.classList.contains('hidden')) return;
      scheduleThumb(true);
    });
  }

  /* ============================================================
     九、导出的数据整理
     ============================================================ */
  function detailRows() {
    return state.filtered.map(function (r) {
      return [
        r.date,
        r.weekday,
        r.shift,
        r.shiftStart,
        r.shiftEnd,
        r.shiftStart2,
        r.shiftEnd2,
        r.mealStart,
        r.mealEnd,
        { value: Math.round(r.hours * 100) / 100, style: 'num' },
        { value: Math.round(r.money * 1000) / 1000, style: 'num' },
        { value: Math.round(r.allowance * 1000) / 1000, style: 'num' },
        { value: Math.round((r.money + r.allowance) * 1000) / 1000, style: 'num' },
        r.title
      ];
    });
  }

  function summaryRows() {
    var s = summarize(state.filtered);
    var now = new Date();
    var stamp = now.getFullYear() + '-' + pad2(now.getMonth() + 1) + '-' + pad2(now.getDate()) +
      ' ' + pad2(now.getHours()) + ':' + pad2(now.getMinutes());

    return [
      ['导出时间', stamp],
      ['筛选范围', rangeText($('exp-from').value, $('exp-to').value)],
      ['班次筛选', state.shifts.length ? state.shifts.join('、') : '全部班次'],
      ['备注关键词', state.keyword || '无'],
      ['记录条数', { value: s.records, style: 'int' }],
      ['出勤天数', { value: s.days, style: 'int' }],
      ['有效工时（小时）', { value: Math.round(s.hours * 100) / 100, style: 'num' }],
      ['基本工资合计（元）', { value: Math.round(s.base * 1000) / 1000, style: 'num' }],
      ['加班补贴合计（元）', { value: Math.round(s.allow * 1000) / 1000, style: 'num' }],
      ['应发合计（元）', { value: Math.round(s.total * 1000) / 1000, style: 'num' }],
      ['平均时薪（元/小时）', { value: s.hours > 0 ? Math.round((s.base / s.hours) * 100) / 100 : 0, style: 'num' }],
      ['平均每日基本工资（元/天）', { value: s.days > 0 ? Math.round((s.base / s.days) * 100) / 100 : 0, style: 'num' }]
    ];
  }

  function fileName(ext) {
    var from = $('exp-from').value;
    var to = $('exp-to').value;
    var label = from && to ? from + '至' + to : (from ? from + '起' : (to ? '截至' + to : '全部'));
    return '工资明细_' + label + '.' + ext;
  }

  function downloadBlob(blob, name) {
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = name;
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    setTimeout(function () {
      URL.revokeObjectURL(url);
      if (a.parentNode) a.parentNode.removeChild(a);
    }, 1200);
  }

  /* ============================================================
     九-2、导出全部数据（JSON）
     - 当前是「全部（双写）」：先问导出哪个库；单库模式直接用当前库，不问
     - 选完库再选「下载 JSON 文件」或「复制 JSON 文本」
     - JSON 结构与 tools/import-supabase.js 需要的 { ..., records: [...] } 一致
     ============================================================ */
  var JSON_FIELDS = ['objectId', 'date', 'shift', 'shiftStart', 'shiftEnd', 'shiftStart2', 'shiftEnd2',
    'mealStart', 'mealEnd', 'money', 'allowance', 'title', 'type', 'mealSelectVal'];

  function jsonSourceNow() {
    if (typeof DB !== 'undefined' && DB && typeof DB.getSource === 'function') return DB.getSource();
    return 'lean';
  }

  function sourceName(key) {
    if (typeof DB !== 'undefined' && DB && typeof DB.sourceLabel === 'function') {
      try { return DB.sourceLabel(key); } catch (e) { /* 用下面的兜底 */ }
    }
    if (key === 'supabase') return 'Supabase';
    if (key === 'both') return '全部（双写）';
    return 'LeanCloud';
  }

  function plainRecord(row) {
    var raw = null;
    if (row && typeof row.toJSON === 'function') {
      try { raw = row.toJSON(); } catch (e) { raw = null; }
    }
    if (!raw) raw = (row && row._raw) || row || {};

    var out = {};
    JSON_FIELDS.forEach(function (k) {
      var v = raw[k];
      if (v === undefined || v === null || v === '') return;
      if (k === 'money' || k === 'allowance') out[k] = safeNum(v);
      else if (k === 'objectId') out[k] = String(v);
      else out[k] = v;
    });
    if (!out.objectId && row) {
      var fallback = row.objectId || row.id;
      if (fallback) out.objectId = String(fallback);
    }
    var created = raw.createdAt || raw.created_at;
    var updated = raw.updatedAt || raw.updated_at;
    if (created) out.createdAt = created instanceof Date ? created.toISOString() : String(created);
    if (updated) out.updatedAt = updated instanceof Date ? updated.toISOString() : String(updated);
    return out;
  }

  /* 读该库的全部记录（和页面筛选无关），按日期升序，方便人看也方便再导入 */
  function allRecordsOf(sourceKey) {
    var key = sourceKey || jsonSourceNow();
    var task;
    if (typeof DB !== 'undefined' && DB && typeof DB.readRecords === 'function') {
      task = DB.readRecords(key);
    } else {
      task = fetchBills();
    }
    return Promise.resolve(task).then(function (list) {
      var rows = (list || []).map(plainRecord);
      rows.sort(function (a, b) {
        var d = String(a.date || '').localeCompare(String(b.date || ''));
        return d !== 0 ? d : String(a.objectId || '').localeCompare(String(b.objectId || ''));
      });
      return rows;
    });
  }

  function buildAllJson(sourceKey) {
    return allRecordsOf(sourceKey).then(function (records) {
      var key = sourceKey || jsonSourceNow();
      var now = new Date();
      var stamp = now.getFullYear() + '-' + pad2(now.getMonth() + 1) + '-' + pad2(now.getDate()) +
        ' ' + pad2(now.getHours()) + ':' + pad2(now.getMinutes());
      return {
        app: '工资表',
        version: 1,
        exportedAt: stamp,
        source: key,
        sourceLabel: sourceName(key),
        count: records.length,
        records: records
      };
    });
  }

  function jsonFileName(key) {
    var d = new Date();
    var stamp = d.getFullYear() + pad2(d.getMonth() + 1) + pad2(d.getDate());
    var who = key === 'supabase' ? 'Supabase' : 'LeanCloud';
    return '工资表全部数据_' + who + '_' + stamp + '.json';
  }

  function renderJsonHint() {
    var el = $('exp-json-hint');
    if (!el) return;
    var key = jsonSourceNow();
    el.textContent = key === 'both'
      ? '当前是「全部（双写）」：点击导出后先选 LeanCloud 还是 Supabase'
      : '当前数据源：' + sourceName(key) + '（导出该库全部记录）';
  }

  /* ==================== 选择弹窗（通用） ==================== */
  var chooserEl = null;

  function closeChooser() {
    if (chooserEl && chooserEl.parentNode) chooserEl.parentNode.removeChild(chooserEl);
    chooserEl = null;
  }

  /* 返回 Promise：选中返回 value，取消 / Esc 返回 null */
  function chooseModal(opts) {
    closeChooser();
    return new Promise(function (resolve) {
      var wrap = document.createElement('div');
      wrap.className = 'exp-modal';
      wrap.innerHTML =
        '<div class="exp-modal-mask" data-cancel="1"></div>' +
        '<div class="exp-modal-panel" role="dialog" aria-modal="true">' +
          '<div class="exp-modal-head">' +
            '<span class="exp-modal-title">' + escapeHtml(opts.title) + '</span>' +
            '<button class="exp-modal-x" type="button" data-cancel="1" aria-label="关闭">×</button>' +
          '</div>' +
          (opts.desc ? '<p class="exp-modal-desc">' + escapeHtml(opts.desc) + '</p>' : '') +
          '<div class="exp-modal-opts">' +
            (opts.options || []).map(function (o) {
              return '<button class="exp-modal-opt" type="button" data-value="' + escapeHtml(o.value) + '">' +
                '<span class="opt-main">' + escapeHtml(o.label) + '</span>' +
                (o.hint ? '<span class="opt-hint">' + escapeHtml(o.hint) + '</span>' : '') +
                '</button>';
            }).join('') +
          '</div>' +
          '<button class="exp-modal-cancel" type="button" data-cancel="1">取消</button>' +
        '</div>';
      document.body.appendChild(wrap);
      chooserEl = wrap;
      requestAnimationFrame(function () { wrap.classList.add('show'); });

      function finish(val) {
        document.removeEventListener('keydown', onKey);
        closeChooser();
        resolve(val);
      }
      function onKey(e) { if (e.key === 'Escape') finish(null); }

      document.addEventListener('keydown', onKey);
      wrap.addEventListener('click', function (e) {
        var opt = e.target.closest('[data-value]');
        if (opt) { finish(opt.getAttribute('data-value')); return; }
        if (e.target.closest('[data-cancel]')) finish(null);
      });
    });
  }

  function copyText(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      return navigator.clipboard.writeText(text);
    }
    return new Promise(function (resolve, reject) {
      var ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.left = '-9999px';
      ta.style.top = '0';
      document.body.appendChild(ta);
      ta.focus();
      ta.select();
      var ok = false;
      try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
      document.body.removeChild(ta);
      if (ok) resolve();
      else reject(new Error('浏览器不允许自动复制'));
    });
  }

  /* 复制失败时的兜底：把全文摊出来，手动全选复制 */
  function showJsonTextView(text, payload) {
    closeChooser();
    var wrap = document.createElement('div');
    wrap.className = 'exp-modal';
    wrap.innerHTML =
      '<div class="exp-modal-mask" data-cancel="1"></div>' +
      '<div class="exp-modal-panel wide" role="dialog" aria-modal="true">' +
        '<div class="exp-modal-head"><span class="exp-modal-title">复制 JSON 文本</span>' +
          '<button class="exp-modal-x" type="button" data-cancel="1" aria-label="关闭">×</button></div>' +
        '<p class="exp-modal-desc">浏览器没放行自动复制，点下面的文本框全选后按 Ctrl+C 即可（共 ' +
          escapeHtml((payload && payload.count) || 0) + ' 条）</p>' +
        '<textarea class="exp-modal-text" readonly>' + escapeHtml(text) + '</textarea>' +
        '<div class="exp-modal-foot">' +
          '<button class="exp-modal-cancel" type="button" data-cancel="1">关闭</button>' +
          '<button class="exp-btn primary" type="button" data-selectall="1">全选文本</button>' +
        '</div>' +
      '</div>';
    document.body.appendChild(wrap);
    chooserEl = wrap;
    requestAnimationFrame(function () { wrap.classList.add('show'); });
    var ta = wrap.querySelector('.exp-modal-text');
    wrap.addEventListener('click', function (e) {
      if (e.target.closest('[data-selectall]')) { ta.focus(); ta.select(); return; }
      if (e.target.closest('[data-cancel]')) closeChooser();
    });
  }

  function resetJsonBtn() {
    var btn = $('exp-json');
    if (btn) { btn.disabled = false; btn.textContent = '导出全部数据（JSON）'; }
  }

  function exportAllJson() {
    var btn = $('exp-json');
    var current = jsonSourceNow();

    // 第一步：两个库并存时先问导出哪个库；单库模式直接用当前库
    var step1 = current === 'both'
      ? chooseModal({
          title: '导出全部数据（JSON）',
          desc: '当前是「全部（双写）」，两个库各有一份数据，请选择导出哪个库',
          options: [
            { value: 'lean', label: 'LeanCloud', hint: '导出 LeanCloud 全部记录' },
            { value: 'supabase', label: 'Supabase', hint: '导出 Supabase 全部记录' }
          ]
        })
      : Promise.resolve(current);

    step1.then(function (key) {
      if (!key) return null;
      // 第二步：下载文件 / 复制文本
      return chooseModal({
        title: '选择导出方式',
        desc: sourceName(key) + ' · 全部记录（不受上方筛选影响）',
        options: [
          { value: 'download', label: '下载 JSON 文件', hint: '保存到本地，可当完整备份或迁移用' },
          { value: 'copy', label: '复制 JSON 文本', hint: '复制到剪贴板，方便直接粘贴' }
        ]
      }).then(function (method) {
        return method ? { key: key, method: method } : null;
      });
    }).then(function (job) {
      if (!job) return null;
      if (btn) { btn.disabled = true; btn.textContent = '正在读取全部数据…'; }

      return buildAllJson(job.key).then(function (payload) {
        var text = JSON.stringify(payload, null, 2);
        if (job.method === 'download') {
          downloadBlob(new Blob([text], { type: 'application/json;charset=utf-8' }), jsonFileName(job.key));
          notify('success', '已开始下载 JSON', payload.count + ' 条记录 · ' + sourceName(job.key));
          return;
        }
        return copyText(text).then(function () {
          notify('success', 'JSON 已复制到剪贴板', payload.count + ' 条记录 · ' + sourceName(job.key));
        }).catch(function () {
          showJsonTextView(text, payload);
        });
      }).catch(function (err) {
        notify('error', '导出全部数据失败', (err && err.message) || '读取记录失败');
      }).then(resetJsonBtn);
    }).catch(function (err) {
      notify('error', '导出全部数据失败', (err && err.message) || '未知错误');
      resetJsonBtn();
    });
  }

  /* ============================================================
     十、CSV
     ============================================================ */
  function csvCell(v) {
    var s = String(v === null || v === undefined ? '' : v);
    if (/[",\n\r]/.test(s)) return '"' + s.replace(/"/g, '""') + '"';
    return s;
  }

  function buildCsvBlob() {
    if (!state.filtered.length) throw new Error('当前没有可导出的记录');
    var lines = [];
    lines.push(DETAIL_HEADER.map(csvCell).join(','));
    state.filtered.forEach(function (r) {
      lines.push([
        r.date, r.weekday, r.shift, r.shiftStart, r.shiftEnd,
        r.shiftStart2, r.shiftEnd2, r.mealStart, r.mealEnd,
        (Math.round(r.hours * 100) / 100).toFixed(2),
        r.money.toFixed(3), r.allowance.toFixed(3), (r.money + r.allowance).toFixed(3),
        r.title
      ].map(csvCell).join(','));
    });
    return new Blob(['\ufeff' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8' });
  }

  /* ===== XLSX-WRITER-START ===== */
  /* 轻量 xlsx 生成器：不使用外部库，按 OOXML 结构直接打包 ZIP（store 模式） */
  var CRC_TABLE = (function () {
    var t = new Uint32Array(256);
    for (var i = 0; i < 256; i++) {
      var c = i;
      for (var k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
      t[i] = c >>> 0;
    }
    return t;
  })();

  function crc32(bytes) {
    var c = 0xFFFFFFFF;
    for (var i = 0; i < bytes.length; i++) {
      c = CRC_TABLE[(c ^ bytes[i]) & 0xFF] ^ (c >>> 8);
    }
    return (c ^ 0xFFFFFFFF) >>> 0;
  }

  function u16(buf, off, v) {
    buf[off] = v & 0xFF;
    buf[off + 1] = (v >>> 8) & 0xFF;
  }

  function u32(buf, off, v) {
    buf[off] = v & 0xFF;
    buf[off + 1] = (v >>> 8) & 0xFF;
    buf[off + 2] = (v >>> 16) & 0xFF;
    buf[off + 3] = (v >>> 24) & 0xFF;
  }

  function concatBytes(parts) {
    var len = 0, i;
    for (i = 0; i < parts.length; i++) len += parts[i].length;
    var out = new Uint8Array(len);
    var p = 0;
    for (i = 0; i < parts.length; i++) { out.set(parts[i], p); p += parts[i].length; }
    return out;
  }

  function toBytes(v) {
    if (v instanceof Uint8Array) return v;
    return new TextEncoder().encode(String(v));
  }

  function zipStore(entries) {
    var now = new Date();
    var dosTime = ((now.getHours() & 0x1F) << 11) | ((now.getMinutes() & 0x3F) << 5) | ((now.getSeconds() >> 1) & 0x1F);
    var dosDate = (((now.getFullYear() - 1980) & 0x7F) << 9) | (((now.getMonth() + 1) & 0x0F) << 5) | (now.getDate() & 0x1F);

    var chunks = [];
    var central = [];
    var offset = 0;

    entries.forEach(function (e) {
      var name = new TextEncoder().encode(e.name);
      var data = toBytes(e.data);
      var crc = crc32(data);

      var lh = new Uint8Array(30 + name.length);
      u32(lh, 0, 0x04034b50);
      u16(lh, 4, 20);
      u16(lh, 6, 0x0800);
      u16(lh, 8, 0);
      u16(lh, 10, dosTime);
      u16(lh, 12, dosDate);
      u32(lh, 14, crc);
      u32(lh, 18, data.length);
      u32(lh, 22, data.length);
      u16(lh, 26, name.length);
      u16(lh, 28, 0);
      lh.set(name, 30);
      chunks.push(lh, data);

      var ch = new Uint8Array(46 + name.length);
      u32(ch, 0, 0x02014b50);
      u16(ch, 4, 20);
      u16(ch, 6, 20);
      u16(ch, 8, 0x0800);
      u16(ch, 10, 0);
      u16(ch, 12, dosTime);
      u16(ch, 14, dosDate);
      u32(ch, 16, crc);
      u32(ch, 20, data.length);
      u32(ch, 24, data.length);
      u16(ch, 28, name.length);
      u16(ch, 30, 0);
      u16(ch, 32, 0);
      u16(ch, 34, 0);
      u16(ch, 36, 0);
      u32(ch, 38, 0);
      u32(ch, 42, offset);
      ch.set(name, 46);
      central.push(ch);

      offset += lh.length + data.length;
    });

    var centralBytes = concatBytes(central);
    var eocd = new Uint8Array(22);
    u32(eocd, 0, 0x06054b50);
    u16(eocd, 4, 0);
    u16(eocd, 6, 0);
    u16(eocd, 8, entries.length);
    u16(eocd, 10, entries.length);
    u32(eocd, 12, centralBytes.length);
    u32(eocd, 16, offset);
    u16(eocd, 20, 0);

    return concatBytes(chunks.concat([centralBytes, eocd]));
  }

  var XML_HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';

  function xmlEsc(v) {
    return String(v === null || v === undefined ? '' : v).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }[c];
    });
  }

  function colLetter(n) {
    var s = '';
    while (n > 0) {
      var m = (n - 1) % 26;
      s = String.fromCharCode(65 + m) + s;
      n = Math.floor((n - 1) / 26);
    }
    return s;
  }

  function stringCell(ref, value, styleIdx) {
    var s = (value === null || value === undefined) ? '' : String(value);
    if (s === '') return '';
    var st = styleIdx ? ' s="' + styleIdx + '"' : '';
    return '<c r="' + ref + '"' + st + ' t="inlineStr"><is><t xml:space="preserve">' + xmlEsc(s) + '</t></is></c>';
  }

  function cellXml(ref, item, isHeader) {
    if (item === null || item === undefined) return '';
    if (isHeader) return stringCell(ref, item, 1);

    if (typeof item === 'object' && item.value !== undefined) {
      if (item.style === 'int') return '<c r="' + ref + '" s="3"><v>' + (Number(item.value) || 0) + '</v></c>';
      if (item.style === 'num') return '<c r="' + ref + '" s="2"><v>' + (Number(item.value) || 0) + '</v></c>';
      return stringCell(ref, item.value, 0);
    }
    if (typeof item === 'number' && isFinite(item)) return '<c r="' + ref + '" s="2"><v>' + item + '</v></c>';
    return stringCell(ref, item, 0);
  }

  function sheetXml(header, rows, widths) {
    var totalCols = header.length;
    var xml = XML_HEAD + '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">';
    xml += '<dimension ref="A1:' + colLetter(totalCols) + (rows.length + 1) + '"/>';
    xml += '<sheetViews><sheetView workbookViewId="0">' +
      '<pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/>' +
      '<selection pane="bottomLeft" activeCell="A2" sqref="A2"/>' +
      '</sheetView></sheetViews>';
    xml += '<sheetFormatPr defaultRowHeight="16"/>';
    if (widths && widths.length) {
      xml += '<cols>';
      widths.forEach(function (w, i) {
        xml += '<col min="' + (i + 1) + '" max="' + (i + 1) + '" width="' + w + '" customWidth="1"/>';
      });
      xml += '</cols>';
    }
    xml += '<sheetData>';
    xml += '<row r="1" ht="24" customHeight="1">';
    header.forEach(function (h, i) {
      xml += '<c r="' + colLetter(i + 1) + '1" s="1" t="inlineStr"><is><t>' + xmlEsc(h) + '</t></is></c>';
    });
    xml += '</row>';
    rows.forEach(function (row, ri) {
      var rn = ri + 2;
      xml += '<row r="' + rn + '">';
      for (var ci = 0; ci < header.length; ci++) {
        xml += cellXml(colLetter(ci + 1) + rn, row[ci], false);
      }
      xml += '</row>';
    });
    xml += '</sheetData>';
    xml += '<autoFilter ref="A1:' + colLetter(totalCols) + (rows.length + 1) + '"/>';
    xml += '</worksheet>';
    return xml;
  }

  function stylesXml() {
    return XML_HEAD +
      '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
      '<fonts count="2">' +
      '<font><sz val="11"/><color theme="1"/><name val="Calibri"/><family val="2"/></font>' +
      '<font><b/><sz val="11"/><color rgb="FF1B3358"/><name val="Calibri"/><family val="2"/></font>' +
      '</fonts>' +
      '<fills count="3">' +
      '<fill><patternFill patternType="none"/></fill>' +
      '<fill><patternFill patternType="gray125"/></fill>' +
      '<fill><patternFill patternType="solid"><fgColor rgb="FFFDE7F1"/><bgColor indexed="64"/></patternFill></fill>' +
      '</fills>' +
      '<borders count="2">' +
      '<border><left/><right/><top/><bottom/><diagonal/></border>' +
      '<border><left/><right/><top/><bottom style="thin"><color rgb="FFD6E2F0"/></bottom><diagonal/></border>' +
      '</borders>' +
      '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
      '<cellXfs count="4">' +
      '<xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyBorder="1"/>' +
      '<xf numFmtId="0" fontId="1" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1">' +
      '<alignment horizontal="center" vertical="center"/></xf>' +
      '<xf numFmtId="2" fontId="0" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyBorder="1"/>' +
      '<xf numFmtId="1" fontId="0" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyBorder="1"/>' +
      '</cellXfs>' +
      '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>' +
      '</styleSheet>';
  }

  function contentTypesXml() {
    return XML_HEAD +
      '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
      '<Default Extension="xml" ContentType="application/xml"/>' +
      '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
      '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>' +
      '<Override PartName="/xl/worksheets/sheet2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>' +
      '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>' +
      '</Types>';
  }

  function rootRelsXml() {
    return XML_HEAD +
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>' +
      '</Relationships>';
  }

  function workbookXml() {
    return XML_HEAD +
      '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" ' +
      'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
      '<sheets>' +
      '<sheet name="工资明细" sheetId="1" r:id="rId1"/>' +
      '<sheet name="汇总统计" sheetId="2" r:id="rId2"/>' +
      '</sheets>' +
      '</workbook>';
  }

  function workbookRelsXml() {
    return XML_HEAD +
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>' +
      '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/>' +
      '<Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>' +
      '</Relationships>';
  }

  function buildXlsxBytes(detailHeader, detailData, summaryHeader, summaryData) {
    var detail = sheetXml(detailHeader, detailData,
      [12, 7, 8, 9, 9, 11, 11, 10, 10, 9, 11, 11, 10, 26]);
    var summary = sheetXml(summaryHeader, summaryData, [26, 20]);

    var files = [
      { name: '[Content_Types].xml', data: contentTypesXml() },
      { name: '_rels/.rels', data: rootRelsXml() },
      { name: 'xl/workbook.xml', data: workbookXml() },
      { name: 'xl/_rels/workbook.xml.rels', data: workbookRelsXml() },
      { name: 'xl/styles.xml', data: stylesXml() },
      { name: 'xl/worksheets/sheet1.xml', data: detail },
      { name: 'xl/worksheets/sheet2.xml', data: summary }
    ];

    return zipStore(files);
  }
  /* ===== XLSX-WRITER-END ===== */

  function buildWorkbookBlob() {
    if (!state.filtered.length) throw new Error('当前没有可导出的记录');
    var bytes = buildXlsxBytes(DETAIL_HEADER, detailRows(), ['项目', '数值'], summaryRows());
    return new Blob([bytes], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
  }

  /* ============================================================
     十、数据概览（图表全部用内联 SVG 手绘，无第三方库）
     ============================================================ */
  var PALETTE = ['#0052D9', '#3D7FFF', '#2BA471', '#E37318', '#9AA4B6', '#C9CFD9'];
  var SHIFT_COLOR = {
    '早班': PALETTE[0],
    '中班': PALETTE[1],
    '晚班': PALETTE[2],
    '拼班': PALETTE[3],
    '休息': PALETTE[4]
  };
  var COMPOSE_BASE = '#0052D9';
  var COMPOSE_ALLOW = '#E37318';

  function fmtMoney(n) {
    return safeNum(n).toFixed(2);
  }

  function axisNum(n) {
    var v = safeNum(n);
    if (v >= 10000) return (v / 10000).toFixed(v >= 100000 ? 0 : 1) + '万';
    return String(Math.round(v));
  }

  function niceMax(v) {
    if (!(v > 0)) return 1;
    var exp = Math.pow(10, Math.floor(Math.log(v) / Math.LN10));
    var f = v / exp;
    var steps = [1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10];
    for (var i = 0; i < steps.length; i++) {
      if (f <= steps[i]) return steps[i] * exp;
    }
    return 10 * exp;
  }

  function monthOf(dateStr) {
    var s = String(dateStr || '');
    return s.length >= 7 ? s.slice(0, 7) : '';
  }

  function monthText(key) {
    return String(Number(String(key).slice(5, 7))) + '月';
  }

  function monthList(count, endKey) {
    var y = Number(endKey.slice(0, 4));
    var m = Number(endKey.slice(5, 7));
    var out = [];
    for (var i = count - 1; i >= 0; i--) {
      var yy = y;
      var mm = m - i;
      while (mm <= 0) { mm += 12; yy -= 1; }
      out.push(String(yy) + '-' + pad2(mm));
    }
    return out;
  }

  function buildMonthMap(list) {
    var map = {};
    list.forEach(function (r) {
      var k = monthOf(r.date);
      if (!k) return;
      var m = map[k] || (map[k] = { key: k, records: 0, days: 0, hours: 0, base: 0, allow: 0, total: 0 });
      m.records += 1;
      if (r.shift !== '休息') {
        m.days += 1;
        m.hours += r.hours;
      }
      m.base += r.money;
      m.allow += r.allowance;
      m.total = m.base + m.allow;
    });
    return map;
  }

  /* 计薪周期 26 日 ~ 次月 25 日：给周期维度出图用 */
  function cycleOf(dateStr) {
    var p = String(dateStr || '').split('-');
    if (p.length < 3) return null;
    var y = Number(p[0]), m = Number(p[1]), d = Number(p[2]);
    if (!y || !m || !d) return null;
    return d >= 26
      ? { start: formatDate(new Date(y, m - 1, 26)), end: formatDate(new Date(y, m, 25)) }
      : { start: formatDate(new Date(y, m - 2, 26)), end: formatDate(new Date(y, m - 1, 25)) };
  }

  function buildCycleMap(list) {
    var map = {};
    list.forEach(function (r) {
      var c = cycleOf(r.date);
      if (!c) return;
      var m = map[c.start] || (map[c.start] = {
        key: c.start, end: c.end, records: 0, days: 0, hours: 0, base: 0, allow: 0, total: 0
      });
      m.records += 1;
      if (r.shift !== '休息') {
        m.days += 1;
        m.hours += r.hours;
      }
      m.base += r.money;
      m.allow += r.allowance;
      m.total = m.base + m.allow;
    });
    return map;
  }

  /* 周期短标签：6.26-7.25 */
  function cycleLabel(item) {
    return Number(item.key.slice(5, 7)) + '.' + Number(item.key.slice(8, 10)) + '-' +
      Number(item.end.slice(5, 7)) + '.' + Number(item.end.slice(8, 10));
  }

  function cycleSeries(map, count) {
    var keys = Object.keys(map).sort();
    if (!keys.length) return [];
    var picked = count ? keys.slice(Math.max(0, keys.length - count)) : keys;
    return picked.map(function (k) { return map[k]; });
  }

  /* 周期内每一天：给「当下周期」的每日曲线/柱图用，没记录的日子也占位（0 元 / 0 小时） */
  function buildDailySeries(list, from, to) {
    var byDate = {};
    list.forEach(function (r) {
      if (!r.date) return;
      var d = byDate[r.date] || (byDate[r.date] = { total: 0, hours: 0, days: 0 });
      d.total += safeNum(r.money) + safeNum(r.allowance);
      if (r.shift !== '休息') {
        d.days += 1;
        d.hours += safeNum(r.hours);
      }
    });
    var out = [];
    var sy = Number(String(from).slice(0, 4)), sm = Number(String(from).slice(5, 7)), sd = Number(String(from).slice(8, 10));
    var ey = Number(String(to).slice(0, 4)), em = Number(String(to).slice(5, 7)), ed = Number(String(to).slice(8, 10));
    var start = new Date(sy, sm - 1, sd);
    var end = new Date(ey, em - 1, ed);
    if (isNaN(start.getTime()) || isNaN(end.getTime()) || end < start) return out;
    for (var t = start.getTime(); t <= end.getTime(); t += 86400000) {
      var ds = formatDate(new Date(t));
      var d = byDate[ds];
      out.push({
        key: ds,
        label: Number(ds.slice(5, 7)) + '.' + Number(ds.slice(8, 10)),
        tip: ds + (d ? '' : ' · 无记录'),
        total: d ? d.total : 0,
        hours: d ? d.hours : 0,
        days: d ? d.days : 0
      });
    }
    return out;
  }

  function recentMonths(map, count) {
    var keys = Object.keys(map).sort();
    var end = keys.length ? keys[keys.length - 1] : formatDate(new Date()).slice(0, 7);
    return monthList(count, end).map(function (k) {
      return map[k] || { key: k, records: 0, days: 0, hours: 0, base: 0, allow: 0, total: 0 };
    });
  }

  function kpiHtml(label, value, unit, cls, num, dec, sub) {
    var attrs = '';
    if (num !== undefined && num !== null) {
      attrs = ' data-num="' + num + '" data-dec="' + (dec || 0) + '"';
    }
    return '<div class="ov-kpi' + (cls ? ' ' + cls : '') + '"' + attrs + '>' +
      '<span class="k-label">' + escapeHtml(label) + '</span>' +
      '<span class="k-value">' + escapeHtml(value) + (unit ? '<small>' + escapeHtml(unit) + '</small>' : '') +
      '</span>' + (sub ? '<span class="k-sub">' + escapeHtml(sub) + '</span>' : '') + '</div>';
  }

  /* 收入趋势：面积折线 */
  function svgTrend(items, width) {
    var W = width || 660, H = 212, padL = 36, padR = 34, padT = 22, padB = 30;
    var n = items.length || 1;
    var iw = W - padL - padR;
    var ih = H - padT - padB;
    var max = niceMax(Math.max.apply(null, items.map(function (it) { return it.total; }).concat([1])));

    var pts = items.map(function (it, idx) {
      var x = n <= 1 ? padL + iw / 2 : padL + idx * iw / (n - 1);
      var y = padT + ih - (it.total / max) * ih;
      return { x: x, y: y };
    });

    var d = pts.map(function (p, i) {
      return (i ? 'L' : 'M') + p.x.toFixed(1) + ',' + p.y.toFixed(1);
    }).join(' ');

    var area = d +
      ' L' + pts[pts.length - 1].x.toFixed(1) + ',' + (padT + ih) +
      ' L' + pts[0].x.toFixed(1) + ',' + (padT + ih) + ' Z';

    var grid = '';
    [0, 0.5, 1].forEach(function (f) {
      var y = padT + ih - f * ih;
      grid += '<line x1="' + padL + '" y1="' + y.toFixed(1) + '" x2="' + (W - padR) + '" y2="' + y.toFixed(1) +
        '" stroke="var(--exp-hairline)" stroke-width="1"' +
        (f === 0 ? '' : ' stroke-dasharray="3 4"') + '/>';
      grid += '<text x="' + (padL - 7) + '" y="' + (y + 3).toFixed(1) + '" text-anchor="end" class="ov-axis-text">' +
        (f === 0 ? '0' : axisNum(max * f)) + '</text>';
    });

    var xlab = '';
    items.forEach(function (it, idx) {
      if (n > 10 && idx % 2 === 1 && idx !== n - 1) return;
      if (n > 10 && idx === n - 2) return;                 /* 倒数第二个让位给末日标签，避免叠字 */
      var isLast = (n > 10 && idx === n - 1);
      xlab += '<text x="' + (isLast ? pts[idx].x + 2 : pts[idx].x).toFixed(1) + '" y="' + (H - 8) +
        '" text-anchor="' + (isLast ? 'end' : 'middle') + '" class="ov-axis-text">' +
        (it.label || monthText(it.key)) + '</text>';
    });

    var dots = '';
    items.forEach(function (it, idx) {
      if (!it.total) return;
      dots += '<circle cx="' + pts[idx].x.toFixed(1) + '" cy="' + pts[idx].y.toFixed(1) +
        '" r="3" fill="' + PALETTE[0] + '" class="ov-dot-pt" style="animation-delay:' +
        (0.12 + idx * 0.03).toFixed(2) + 's"/>';
    });

    /* 每个点的透明热区：悬停出数值气泡 */
    var hits = '';
    items.forEach(function (it, idx) {
      var tipText = (it.tip || it.label || it.key) + ' · ' + fmtMoney(it.total) + ' 元 · ' +
        fmtHours(it.hours) + ' 小时 · ' + it.days + ' 天出勤';
      hits += '<circle class="ov-hit" cx="' + pts[idx].x.toFixed(1) + '" cy="' + pts[idx].y.toFixed(1) +
        '" r="10" fill="transparent" data-tip="' + escapeHtml(tipText) + '"/>';
    });

    var last = items[items.length - 1];
    var lastPt = pts[pts.length - 1];
    var tip = (last && last.total)
      ? '<text x="' + Math.max(lastPt.x - 8, 60).toFixed(1) + '" y="' + Math.max(lastPt.y - 8, 12).toFixed(1) +
        '" text-anchor="end" class="ov-value-text">' + fmtMoney(last.total) + '</text>'
      : '';

    return '<svg viewBox="0 0 ' + W + ' ' + H + '" class="ov-svg" preserveAspectRatio="xMidYMid meet">' +
      '<defs><linearGradient id="ovAreaGrad" x1="0" y1="0" x2="0" y2="1">' +
      '<stop offset="0%" stop-color="#0052D9" stop-opacity="0.18"/>' +
      '<stop offset="100%" stop-color="#0052D9" stop-opacity="0.02"/>' +
      '</linearGradient></defs>' +
      grid +
      '<path class="ov-area" d="' + area + '" fill="url(#ovAreaGrad)"/>' +
      '<path d="' + d + '" fill="none" stroke="' + PALETTE[0] + '" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="ov-line"/>' +
      dots + tip + xlab + hits +
      '</svg>';
  }

  /* 柱状图（工时 / 月度对比用） */
  function svgBars(items, valueKey, color, width, height) {
    var W = width || 640, H = height || 176, padL = 30, padR = 18, padT = 20, padB = 28;
    var iw = W - padL - padR;
    var ih = H - padT - padB;
    var step = iw / (items.length || 1);
    var bw = Math.min(step * 0.5, 36);
    var max = niceMax(Math.max.apply(null, items.map(function (it) { return it[valueKey]; }).concat([1])));
    var bars = '', vals = '', labs = '', skipLab = step < 34;

    items.forEach(function (it, i) {
      var v = safeNum(it[valueKey]);
      var h = max ? (v / max) * ih : 0;
      var x = padL + i * step + (step - bw) / 2;
      var y = padT + ih - h;
      bars += '<rect class="ov-bar-rect" x="' + x.toFixed(1) + '" y="' + y.toFixed(1) + '" width="' + bw.toFixed(1) +
        '" height="' + Math.max(h, 1.5).toFixed(1) + '" rx="' + Math.min(bw / 2, 5).toFixed(1) +
        '" fill="' + color + '" opacity="' + (v > 0 ? 0.92 : 0.14) + '"' +
        ' data-tip="' + escapeHtml((it.tip || it.label || it.key) + ' · ' + fmtHours(v) + ' 小时 · ' +
          (it.days ? it.days + ' 天出勤' : '无出勤')) + '"/>';
      if (v > 0) {
        vals += '<text x="' + (x + bw / 2).toFixed(1) + '" y="' + (y - 6).toFixed(1) +
          '" text-anchor="middle" class="ov-value-text">' + fmtHours(v) + '</text>';
      }
      var total = items.length;
      var showLab = !skipLab || i % 2 === 0 || i === total - 1;
      if (skipLab && i === total - 2) showLab = false;      /* 倒数第二个让位给末日标签 */
      if (showLab) {
        var isLastBar = skipLab && i === total - 1;
        labs += '<text x="' + (x + bw / 2 + (isLastBar ? 2 : 0)).toFixed(1) + '" y="' + (H - 9) +
          '" text-anchor="' + (isLastBar ? 'end' : 'middle') + '" class="ov-axis-text">' +
          (it.label || monthText(it.key)) + '</text>';
      }
    });

    return '<svg viewBox="0 0 ' + W + ' ' + H + '" class="ov-svg">' + bars + vals + labs + '</svg>';
  }

  /* 环形图（班次分布） */
  function svgDonut(items, total, centerLabel) {
    var S = 180, r = 63, sw = 21, cx = S / 2, cy = S / 2;
    var C = 2 * Math.PI * r;
    var acc = 0;
    var ring = '';

    items.forEach(function (it) {
      var frac = total ? it.value / total : 0;
      var len = Math.max(frac * C - 3, 0.6);
      var off = -(acc * C) - 1.5;
      var pct = total ? Math.round(frac * 100) : 0;
      ring += '<circle class="ov-arc" cx="' + cx + '" cy="' + cy + '" r="' + r + '" fill="none" stroke="' + it.color +
        '" stroke-width="' + sw + '" stroke-dasharray="' + len.toFixed(2) + ' ' + (C - len).toFixed(2) +
        '" stroke-dashoffset="' + off.toFixed(2) + '" transform="rotate(-90 ' + cx + ' ' + cy + ')"' +
        ' data-name="' + escapeHtml(it.name) + '" data-val="' + it.value + '" data-pct="' + pct + '"' +
        ' data-tip="' + escapeHtml(it.name + ' · ' + it.value + ' 条 · ' + pct + '%') + '"/>';
      acc += frac;
    });

    return '<svg viewBox="0 0 ' + S + ' ' + S + '" class="ov-svg ov-donut" data-total="' + total +
      '" data-cap="' + escapeHtml(centerLabel) + '">' + ring +
      '<text id="ov-donut-num" x="' + cx + '" y="' + (cy + 3) + '" text-anchor="middle" class="ov-donut-num">' +
        total + '</text>' +
      '<text id="ov-donut-cap" x="' + cx + '" y="' + (cy + 20) + '" text-anchor="middle" class="ov-donut-cap">' +
        escapeHtml(centerLabel) + '</text>' +
      '</svg>';
  }

  /* ============================================================
     十、数据概览（指标大盘）
     版式参考 Ant Design「数据可视化页」规范：概览先行、一卡一主题、
     模块控制在 5–9 个、核心指标平铺在页面顶部、附筛选器。
     图表全部用内联 SVG 手绘，无第三方库。
     ============================================================ */
  var ovRange = 'all';

  function rangeRecords(records, range) {
    if (!range || range === 'all') return records;
    if (range === 'cycle') {
      var c = cycleRange(new Date());
      var cs = formatDate(c.start);
      var ce = formatDate(c.end);
      return records.filter(function (r) {
        return r.date && r.date >= cs && r.date <= ce;
      });
    }
    /* 近 6 个月 = 最近 6 个计薪周期（26 日 ~ 次月 25 日），不按自然月切 */
    var keys = Object.keys(buildCycleMap(records)).sort();
    if (!keys.length) return records;
    var keep = {};
    keys.slice(Math.max(0, keys.length - 6)).forEach(function (k) { keep[k] = 1; });
    return records.filter(function (r) {
      var cy = cycleOf(r.date);
      return cy && keep[cy.start];
    });
  }

  function ovRangeText() {
    if (ovRange === 'cycle') {
      var c = cycleRange(new Date());
      return '本计薪周期 ' + formatDate(c.start).slice(5) + ' 至 ' + formatDate(c.end).slice(5);
    }
    if (ovRange === 'all') return '全部周期';
    return '近 6 个周期';
  }

  function buildOverviewUI() {
    var ov = overviewView;
    if (!ov || ov.getAttribute('data-built') === '1') return;
    ov.setAttribute('data-built', '1');

    ov.innerHTML =
      '<div class="ov-page">' +
        '<header class="ov-head">' +
          '<div class="ov-head-left">' +
            '<h2 class="ov-title">数据概览</h2>' +
            '<p class="ov-sub">周期趋势、班次结构与收入构成，一屏看全</p>' +
          '</div>' +
          '<div class="ov-head-tools">' +
            '<div class="ov-range" id="ov-range" role="group" aria-label="统计范围">' +
              '<button type="button" class="on" data-range="all">全部</button>' +
              '<button type="button" data-range="6">近 6 个月</button>' +
              '<button type="button" data-range="cycle">当下周期</button>' +
            '</div>' +
            '<span class="exp-status" id="ov-status" data-tip="当前读取：LeanCloud" data-tip-touch="1" data-tip-static="1"><span class="exp-dot"></span>' +
              '<span id="ov-status-text">待读取</span></span>' +
          '</div>' +
        '</header>' +

        '<div class="ov-grid">' +

          '<section class="exp-card ov-card span-12 ov-anim" style="animation-delay:.02s">' +
            '<div class="exp-card-head"><span class="exp-card-title">关键指标</span>' +
              '<span class="exp-card-meta" id="ov-kpi-meta">全部时间</span></div>' +
            '<div class="ov-kpis" id="ov-kpis"><div class="ov-empty">正在读取数据库…</div></div>' +
          '</section>' +

          '<section class="exp-card ov-card span-8 ov-anim" style="animation-delay:.06s">' +
            '<div class="exp-card-head"><span class="exp-card-title" id="ov-trend-title">周期收入趋势</span>' +
              '<span class="exp-card-meta" id="ov-trend-meta">全部周期</span></div>' +
            '<div class="ov-chart" id="ov-trend"><div class="ov-empty">正在读取数据库…</div></div>' +
          '</section>' +

          '<section class="exp-card ov-card span-4 ov-anim" style="animation-delay:.09s">' +
            '<div class="exp-card-head"><span class="exp-card-title">班次分布</span>' +
              '<span class="exp-card-meta" id="ov-pie-meta">全部时间</span></div>' +
            '<div id="ov-pie"><div class="ov-empty">正在读取数据库…</div></div>' +
          '</section>' +

          '<section class="exp-card ov-card span-6 ov-anim" style="animation-delay:.12s">' +
            '<div class="exp-card-head"><span class="exp-card-title">周期工资对比</span>' +
              '<span class="exp-card-meta" id="ov-month-meta">最近 6 个周期</span></div>' +
            '<div id="ov-month"><div class="ov-empty">正在读取数据库…</div></div>' +
          '</section>' +

          '<section class="exp-card ov-card span-6 ov-anim" style="animation-delay:.18s">' +
            '<div class="exp-card-head"><span class="exp-card-title" id="ov-hours-title">周期工时</span>' +
              '<span class="exp-card-meta" id="ov-hours-meta">全部周期</span></div>' +
            '<div class="ov-chart" id="ov-hours"><div class="ov-empty">正在读取数据库…</div></div>' +
          '</section>' +

          '<section class="exp-card ov-card span-4 ov-anim" style="animation-delay:.15s">' +
            '<div class="exp-card-head"><span class="exp-card-title">收入构成</span>' +
              '<span class="exp-card-meta" id="ov-compose-meta">全部时间</span></div>' +
            '<div id="ov-compose"><div class="ov-empty">正在读取数据库…</div></div>' +
          '</section>' +

          '<section class="exp-card ov-card span-4 ov-anim" style="animation-delay:.21s">' +
            '<div class="exp-card-head"><span class="exp-card-title">星期分布</span>' +
              '<span class="exp-card-meta" id="ov-week-meta">出勤天数</span></div>' +
            '<div id="ov-week"><div class="ov-empty">正在读取数据库…</div></div>' +
          '</section>' +

          '<section class="exp-card ov-card span-4 ov-anim" style="animation-delay:.24s">' +
            '<div class="exp-card-head"><span class="exp-card-title">最近记录</span>' +
              '<span class="exp-card-meta" id="ov-recent-meta">最新 6 条</span></div>' +
            '<div id="ov-recent"><div class="ov-empty">正在读取数据库…</div></div>' +
          '</section>' +

        '</div>' +
      '</div>';

    bindOverviewRange();
  }

  function bindOverviewRange() {
    var box = $('ov-range');
    if (!box || box.getAttribute('data-bound') === '1') return;
    box.setAttribute('data-bound', '1');
    box.addEventListener('click', function (e) {
      var btn = e.target.closest('[data-range]');
      if (!btn) return;
      ovRange = btn.getAttribute('data-range') || 'all';
      Array.prototype.forEach.call(box.querySelectorAll('[data-range]'), function (x) {
        x.classList.toggle('on', x === btn);
      });
      renderOverview();
    });
  }

  function renderOverview() {
    if (!overviewView || !$('ov-kpis')) return;

    var statusText = $('ov-status-text');
    var chip = $('ov-status');
    // 概览页的「已连接 · N 条」也挂当前读取库的提示（读的是同一个 DB.readRecords）
    if (chip) chip.setAttribute('data-tip', '当前读取：' + dbReadLabel());

    if (state.error) {
      chip.className = 'exp-status fail';
      statusText.textContent = '读取失败';
      $('ov-kpis').innerHTML = '<div class="ov-empty">读取失败，请回导出页点「刷新」重试</div>';
      return;
    }

    if (!state.loaded) {
      chip.className = 'exp-status connecting';
      statusText.textContent = '读取中';
      return;
    }

    var label = ovRangeText();
    var src = rangeRecords(state.all, ovRange);
    var sum = summarize(src);

    /* 统一口径：一切按计薪周期（26 日 ~ 次月 25 日）分组，卡片 x 轴都取自这里 */
    var cmap = buildCycleMap(src);
    var ckeys = Object.keys(cmap).sort();
    var cycleBars = cycleSeries(cmap, 0).map(function (m) {
      m.label = cycleLabel(m);
      m.tip = m.key + ' ~ ' + m.end;
      return m;
    });

    var isCycle = ovRange === 'cycle';
    var axisItems, axisMeta, trendTitle, hoursTitle, windowLabel;

    if (isCycle) {
      /* 当下周期：趋势/工时都拆到周期内的每一天，未来日期不占位 */
      var cr = cycleRange(new Date());
      var cs = formatDate(cr.start);
      var ce = formatDate(cr.end);
      var todayStr = formatDate(new Date());
      var lastDay = ce < todayStr ? ce : todayStr;
      axisItems = buildDailySeries(src, cs, lastDay);
      axisMeta = cycleLabel({ key: cs, end: ce }) + ' · 每日';
      trendTitle = '周期内每日收入';
      hoursTitle = '周期内每日工时';
      windowLabel = '本计薪周期 ' + cs.slice(5) + ' 至 ' + ce.slice(5);
    } else {
      axisItems = cycleBars;
      trendTitle = '周期收入趋势';
      hoursTitle = '周期工时';
      axisMeta = ovRange === '6'
        ? '近 6 个周期 · 共 ' + axisItems.length + ' 个'
        : '全部 ' + axisItems.length + ' 个周期';
      windowLabel = axisMeta;
    }

    var cycleMeta = isCycle
      ? '本期 ' + (cycleBars[0] ? cycleBars[0].label : '')
      : axisMeta;

    chip.className = 'exp-status ok';
    statusText.textContent = '已连接 · ' + state.all.length + ' 条';

    /* 平均时薪：剔除试用期 3–5 月，统一按正式工 2900/208 折算，随筛选实时重算 */
    var RATE_FORMAL = 2900 / 208;
    var formalHours = 0, formalMoney = 0;
    src.forEach(function (r) {
      if (r.shift === '休息' || !r.date || r.date < '2026-06-01') return;
      formalHours += safeNum(r.hours);
      formalMoney += round3(safeNum(r.hours) * RATE_FORMAL) + safeNum(r.allowance);
    });
    var rate = formalHours > 0 ? formalMoney / formalHours : 0;
    var perDay = sum.days ? sum.hours / sum.days : 0;
    var restCount = src.filter(function (r) { return r.shift === '休息'; }).length;
    var shareTips = state.all.length ? Math.round((src.length / state.all.length) * 100) : 0;

    /* 关键指标：一屏平铺，卡片同时给出辅助说明 */
    $('ov-kpis').innerHTML =
      kpiHtml('累计收入', fmtMoney(sum.total), '元', 'money', Math.round(sum.total * 100) / 100, 2,
        '基本 ' + fmtMoney(sum.base) + ' + 补贴 ' + fmtMoney(sum.allow)) +
      kpiHtml('有效工时', fmtHours(sum.hours), '小时', '', Math.round(sum.hours * 10) / 10, sum.hours % 1 ? 1 : 0,
        sum.days ? '日均 ' + perDay.toFixed(2) + ' 小时' : '暂无出勤') +
      kpiHtml('出勤天数', String(sum.days), '天', '', sum.days, 0,
        '含休息 ' + restCount + ' 天 · 覆盖 ' + ckeys.length + ' 个周期') +
      kpiHtml('平均时薪', rate.toFixed(2), '元/时', 'hot', Math.round(rate * 100) / 100, 2,
        '正式工 2900 折算 · 不含试用期 3–5 月') +
      kpiHtml('记录条数', String(sum.records), '条', '', sum.records, 0,
        src.length === state.all.length ? '全部记录' : '占全部 ' + shareTips + '%') +
      kpiHtml('覆盖周期', String(ckeys.length), '个', '', ckeys.length, 0,
        ckeys.length ? cycleLabel(cmap[ckeys[0]]) + ' 起' : '暂无数据');

    $('ov-kpi-meta').textContent = ckeys.length
      ? cycleLabel(cmap[ckeys[0]]) + ' 起 · ' + label
      : label;

    var curStart = formatDate(cycleRange(new Date()).start);
    var inProgress = ckeys.length && ckeys[ckeys.length - 1] === curStart;
    var running = (isCycle ? '' : (inProgress ? ' · 本期进行中' : ''));
    $('ov-trend-title').textContent = trendTitle;
    $('ov-hours-title').textContent = hoursTitle;
    $('ov-trend-meta').textContent = windowLabel + running;
    $('ov-month-meta').textContent = cycleMeta + running;

    /* 收入趋势：全部/近 6 → 每个周期一个点；当下周期 → 周期内每天一个点 */
    /* 手机上把图表的 viewBox 收窄，字号才不会被等比缩小 */
    var narrow = (window.innerWidth || 1024) < 720;
    $('ov-trend').innerHTML = sum.records
      ? svgTrend(axisItems, narrow ? 440 : 660)
      : '<div class="ov-empty">暂无数据</div>';

    /* 周期工资对比：每个计薪周期一根条 */
    var maxTotal = Math.max.apply(null, cycleBars.map(function (m) { return m.total; }).concat([0]));
    var rows = cycleBars.map(function (m) {
      var pct = maxTotal ? (m.total / maxTotal) * 100 : 0;
      var tipText = m.key + ' ~ ' + m.end + ' · ' + fmtMoney(m.total) + ' 元 · ' + fmtHours(m.hours) + ' 小时 · ' +
        m.days + ' 天 · 占最高周期 ' + pct.toFixed(1) + '%';
      return '<div class="ov-bar-row">' +
        '<div class="bar-head"><span>' + cycleLabel(m) + '</span><b>' + fmtMoney(m.total) + ' 元</b></div>' +
        '<div class="ov-bar-track"><i class="ov-bar-fill" style="width:' + pct.toFixed(1) + '%"' +
          ' data-tip="' + escapeHtml(tipText) + '"></i></div>' +
        '</div>';
    }).join('');
    $('ov-month').innerHTML = rows || '<div class="ov-empty">暂无数据</div>';

    /* 收入构成：单独一张卡讲基本工资与补贴的关系 */
    var baseShare = sum.total ? (sum.base / sum.total) * 100 : 0;
    var allowShare = sum.total ? 100 - baseShare : 0;
    $('ov-compose').innerHTML =
      '<div class="ov-compose">' +
        '<div class="ov-compose-nums">' +
          '<div class="ov-num-block"><span>基本工资</span><b>' + fmtMoney(sum.base) +
            '</b><small>元 · ' + baseShare.toFixed(1) + '%</small></div>' +
          '<div class="ov-num-block allow"><span>加班补贴</span><b>' + fmtMoney(sum.allow) +
            '</b><small>元 · ' + allowShare.toFixed(1) + '%</small></div>' +
        '</div>' +
        '<div class="ov-stack">' +
          '<i style="width:' + baseShare.toFixed(1) + '%;background:' + COMPOSE_BASE + '"' +
            ' data-tip="' + escapeHtml('基本工资 ' + fmtMoney(sum.base) + ' 元 · ' + baseShare.toFixed(1) + '%') + '"></i>' +
          '<i style="width:' + allowShare.toFixed(1) + '%;background:' + COMPOSE_ALLOW + '"' +
            ' data-tip="' + escapeHtml('加班补贴 ' + fmtMoney(sum.allow) + ' 元 · ' + allowShare.toFixed(1) + '%') + '"></i>' +
        '</div>' +
        '<div class="ov-legend">' +
          '<span class="lg"><span class="ov-dot" style="background:' + COMPOSE_BASE + '"></span>基本工资 <b>' +
            baseShare.toFixed(1) + '%</b></span>' +
          '<span class="lg"><span class="ov-dot" style="background:' + COMPOSE_ALLOW + '"></span>加班补贴 <b>' +
            allowShare.toFixed(1) + '%</b></span>' +
        '</div>' +
      '</div>';
    $('ov-compose-meta').textContent = label + ' · 合计 ' + fmtMoney(sum.total) + ' 元';

    /* 班次分布 */
    var shifts = SHIFT_ORDER.map(function (name) {
      var count = 0;
      src.forEach(function (r) { if (r.shift === name) count += 1; });
      return { name: name, value: count, color: SHIFT_COLOR[name] || PALETTE[5] };
    }).filter(function (s) { return s.value > 0; });

    var shiftTotal = shifts.reduce(function (a, s) { return a + s.value; }, 0);

    $('ov-pie').innerHTML = shiftTotal
      ? '<div class="ov-pie-wrap">' +
          '<div class="ov-pie-svg">' + svgDonut(shifts, shiftTotal, '条记录') + '</div>' +
          '<div class="ov-legend" style="margin-top:0">' +
            shifts.map(function (s) {
              return '<span class="lg"><span class="ov-dot" style="background:' + s.color + '"></span>' +
                escapeHtml(s.name) + ' <b>' + s.value + '</b> 条 · ' +
                ((s.value / shiftTotal) * 100).toFixed(0) + '%</span>';
            }).join('') +
          '</div></div>'
      : '<div class="ov-empty">暂无数据</div>';
    $('ov-pie-meta').textContent = label + ' · ' + shiftTotal + ' 条';

    /* 工时：与收入趋势同一根 x 轴（周期 / 周期内每天） */
    var hoursSum = axisItems.reduce(function (a, m) { return a + m.hours; }, 0);
    $('ov-hours').innerHTML = sum.records
      ? svgBars(axisItems, 'hours', PALETTE[2], narrow ? 420 : 640, narrow ? 230 : 320)
      : '<div class="ov-empty">暂无数据</div>';
    $('ov-hours-meta').textContent = axisMeta + ' · ' + fmtHours(hoursSum) + ' 小时';

    /* 星期分布 */
    var wk = [0, 0, 0, 0, 0, 0, 0];
    src.forEach(function (r) {
      if (r.shift === '休息') return;
      var d = new Date(r.date);
      if (!isNaN(d.getTime())) wk[d.getDay()] += 1;
    });
    var wkMax = Math.max.apply(null, wk.concat([1]));
    var order = [1, 2, 3, 4, 5, 6, 0];

    $('ov-week').innerHTML = order.map(function (idx) {
      var pct = (wk[idx] / wkMax) * 100;
      var tipText = WEEK[idx] + ' · ' + wk[idx] + ' 天出勤 · 占最高 ' + pct.toFixed(1) + '%';
      return '<div class="ov-week-row">' +
        '<span>' + WEEK[idx] + '</span>' +
        '<span class="wk-track"><i class="wk-fill" style="width:' + pct.toFixed(1) + '%"' +
          ' data-tip="' + escapeHtml(tipText) + '"></i></span>' +
        '<span class="wk-num">' + wk[idx] + ' 天</span>' +
        '</div>';
    }).join('');
    $('ov-week-meta').textContent = label + ' · 共 ' + sum.days + ' 天';

    /* 最近记录（明细分块，呼应规范的「明细」模板） */
    var recent = src.slice().sort(function (a, b) {
      return String(b.date).localeCompare(String(a.date));
    }).slice(0, 6);

    $('ov-recent').innerHTML = recent.length
      ? '<div class="ov-recent">' + recent.map(function (r) {
          var color = SHIFT_COLOR[r.shift] || PALETTE[5];
          var money = safeNum(r.money) + safeNum(r.allowance);
          var tipText = r.date + ' ' + (r.weekday || '') + ' · ' + r.shift + ' · ' +
            fmtHours(r.hours) + ' 小时 · ' + fmtMoney(money) + ' 元';
          return '<div class="rc-row" data-tip="' + escapeHtml(tipText) + '">' +
            '<span class="rc-dot" style="background:' + color + '"></span>' +
            '<span class="rc-date">' + escapeHtml(String(r.date).slice(5)) +
              '<i>' + escapeHtml(r.weekday || '') + '</i></span>' +
            '<span class="rc-shift">' + escapeHtml(r.shift || '') + '</span>' +
            '<span class="rc-hours">' + fmtHours(r.hours) + ' h</span>' +
            '<b class="rc-money">' + fmtMoney(money) + '</b>' +
          '</div>';
        }).join('') + '</div>'
      : '<div class="ov-empty">暂无数据</div>';
    $('ov-recent-meta').textContent = '最新 ' + recent.length + ' 条 · ' + label;

    /* 切档后重放动效：折线重绘 + KPI 数字重新跳动 */
    ovAnimateCharts();
  }

  /* 图表切换动效：面积淡入 / 折线描线 / KPI 数字滚动 */
  function ovAnimateCharts() {
    var reduce = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    var svg = $('ov-trend') ? $('ov-trend').querySelector('svg') : null;

    if (svg && !reduce) {
      var area = svg.querySelector('.ov-area');
      var line = svg.querySelector('.ov-line');
      if (area) {
        area.style.transition = 'none';
        area.style.opacity = '0';
        requestAnimationFrame(function () {
          area.style.transition = 'opacity 0.55s ease 0.06s';
          area.style.opacity = '1';
        });
      }
      if (line && line.getTotalLength) {
        var len = line.getTotalLength();
        if (len) {
          line.style.transition = 'none';
          line.style.strokeDasharray = len.toFixed(1) + ' ' + len.toFixed(1);
          line.style.strokeDashoffset = len.toFixed(1);
          requestAnimationFrame(function () {
            line.style.transition = 'stroke-dashoffset 0.8s cubic-bezier(0.3, 0.7, 0.35, 1)';
            line.style.strokeDashoffset = '0';
          });
        }
      }
    }

    var cards = $('ov-kpis') ? $('ov-kpis').querySelectorAll('.ov-kpi') : [];
    Array.prototype.forEach.call(cards, function (card) { ovCountUp(card); });
  }

  /* ============================================================
     十一、概览页悬停交互（数值气泡 / KPI 数字滚动 / 环形中心联动）
     ============================================================ */
  function ovTipEl() {
    var el = $('ov-tip');
    if (!el) {
      el = document.createElement('div');
      el.className = 'ov-tip';
      el.id = 'ov-tip';
      el.setAttribute('aria-hidden', 'true');
    }
    // 必须挂在 body 上：外层玻璃容器带 backdrop-filter 会形成包含块，
    // 挂在其内部时 position:fixed 会相对它定位，气泡就会飘到卡片外面。
    if (el.parentNode !== document.body) document.body.appendChild(el);
    return el;
  }

  function ovTipShow(text, x, y) {
    var el = ovTipEl();
    if (!el || !text) return;
    el.textContent = text;
    el.classList.add('show');
    var w = el.offsetWidth || 140;
    var h = el.offsetHeight || 30;
    var left = x + 14;
    if (left + w > window.innerWidth - 10) left = x - w - 14;
    var top = y - h - 14;
    if (top < 10) top = y + 20;
    if (top + h > window.innerHeight - 10) top = window.innerHeight - h - 10;
    el.style.left = Math.max(8, left) + 'px';
    el.style.top = Math.max(8, top) + 'px';
  }

  function ovTipHide() {
    var el = ovTipEl();
    if (el) el.classList.remove('show');
  }

  function ovDonutCenter(svg, num, cap) {
    if (!svg) return;
    var n = svg.querySelector('#ov-donut-num');
    var c = svg.querySelector('#ov-donut-cap');
    if (n) n.textContent = num;
    if (c) c.textContent = cap;
  }

  function ovDonutRestore(svg) {
    if (!svg) return;
    ovDonutCenter(svg, svg.getAttribute('data-total') || '', svg.getAttribute('data-cap') || '');
  }

  function ovCountUp(card) {
    if (card._animating) return;
    var target = Number(card.getAttribute('data-num'));
    var dec = Number(card.getAttribute('data-dec') || 0);
    var valEl = card.querySelector('.k-value');
    if (!valEl || !isFinite(target)) return;
    var unitEl = valEl.querySelector('small');
    var unitHtml = unitEl ? unitEl.outerHTML : '';
    if (card._raf) cancelAnimationFrame(card._raf);
    card._animating = true;
    var start = 0;
    var dur = 640;

    function frame(ts) {
      if (!start) start = ts;
      var p = Math.min((ts - start) / dur, 1);
      var e = 1 - Math.pow(1 - p, 3);
      var cur = target * e;
      valEl.innerHTML = cur.toFixed(dec) + unitHtml;
      if (p < 1) {
        card._raf = requestAnimationFrame(frame);
      } else {
        valEl.innerHTML = target.toFixed(dec) + unitHtml;
        card._raf = 0;
        card._animating = false;
      }
    }
    card._raf = requestAnimationFrame(frame);
  }

  function ovCountRestore(card) {
    var target = Number(card.getAttribute('data-num'));
    var dec = Number(card.getAttribute('data-dec') || 0);
    var valEl = card.querySelector('.k-value');
    if (!valEl || !isFinite(target)) return;
    if (card._raf) { cancelAnimationFrame(card._raf); card._raf = 0; }
    card._animating = false;
    var unitEl = valEl.querySelector('small');
    valEl.innerHTML = target.toFixed(dec) + (unitEl ? unitEl.outerHTML : '');
  }

  function bindOverviewHover() {
    if (!overviewView || overviewView.getAttribute('data-hover') === '1') return;
    overviewView.setAttribute('data-hover', '1');

    // 概览页顶部「已连接」标签用全局那个固定位置的悬浮气泡，这里不再跟鼠标弹一个
    overviewView.addEventListener('mousemove', function (e) {
      var hit = e.target.closest ? e.target.closest('[data-tip]:not([data-tip-static])') : null;
      if (!hit) return;
      ovTipShow(hit.getAttribute('data-tip'), e.clientX, e.clientY);
    });

    overviewView.addEventListener('mouseover', function (e) {
      var hit = e.target.closest ? e.target.closest('[data-tip]:not([data-tip-static])') : null;
      if (!hit) return;
      ovTipShow(hit.getAttribute('data-tip'), e.clientX, e.clientY);

      var arc = e.target.closest('.ov-arc');
      if (arc) {
        var svg = arc.closest('.ov-donut');
        ovDonutCenter(svg, arc.getAttribute('data-val'),
          arc.getAttribute('data-name') + ' ' + arc.getAttribute('data-pct') + '%');
      }

      var kpi = e.target.closest('.ov-kpi');
      if (kpi) ovCountUp(kpi);
    });

    overviewView.addEventListener('mouseout', function (e) {
      var hit = e.target.closest ? e.target.closest('[data-tip]') : null;
      if (hit && hit !== e.relatedTarget && !(hit.contains && hit.contains(e.relatedTarget))) ovTipHide();

      var arc = e.target.closest('.ov-arc');
      if (arc) {
        var svg = arc.closest('.ov-donut');
        if (!(e.relatedTarget && svg && svg.contains(e.relatedTarget))) ovDonutRestore(svg);
      }

      var kpi = e.target.closest('.ov-kpi');
      if (kpi && !(e.relatedTarget && kpi.contains(e.relatedTarget))) ovCountRestore(kpi);
    });

    window.addEventListener('scroll', ovTipHide, { passive: true });
  }

  /* ============================================================
     十二、启动
     ============================================================ */
  /* 一键回到顶部：滚动超过一屏后出现，点击平滑回顶 */
  function bindBackToTop() {
    var btn = $('back-to-top');
    if (!btn || btn.getAttribute('data-bound') === '1') return;
    btn.setAttribute('data-bound', '1');
    function sync() {
      var y = window.pageYOffset || document.documentElement.scrollTop || 0;
      btn.classList.toggle('show', y > 320);
    }
    window.addEventListener('scroll', sync, { passive: true });
    document.addEventListener('scroll', sync, { passive: true, capture: true });
    window.addEventListener('resize', sync);
    btn.addEventListener('click', function () {
      try {
        window.scrollTo({ top: 0, behavior: 'smooth' });
      } catch (e) {
        window.scrollTo(0, 0);
      }
    });
    sync();
  }

  /* 切到「数据导出」标签时重放卡片与统计的入场动效 */
  function expReplayIn() {
    var cards = root.querySelectorAll('.exp-card');
    for (var i = 0; i < cards.length; i++) {
      cards[i].style.animation = 'none';
      cards[i].style.animationDelay = (i * 70) + 'ms';
      void cards[i].offsetWidth;
      cards[i].style.animation = '';
    }
    var stats = root.querySelectorAll('.exp-stat');
    for (var j = 0; j < stats.length; j++) {
      stats[j].style.animation = 'none';
      stats[j].style.animationDelay = (130 + j * 40) + 'ms';
      void stats[j].offsetWidth;
      stats[j].style.animation = '';
    }
    renderSummary(true);
  }

  function watchExportTab() {
    var view = document.getElementById('admin-view');
    if (!view || view.getAttribute('data-exp-watch') === '1') return;
    view.setAttribute('data-exp-watch', '1');
    var prev = view.getAttribute('data-tab');
    new MutationObserver(function () {
      var cur = view.getAttribute('data-tab');
      if (cur === 'export' && prev !== 'export') setTimeout(expReplayIn, 24);
      prev = cur;
    }).observe(view, { attributes: true, attributeFilter: ['data-tab'] });
  }

  function boot() {
    buildUI();
    buildOverviewUI();
    bindUI();
    initDefaults();
    bindNav();
    bindOverviewHover();
    bindBackToTop();
    watchExportTab();
    renderJsonHint();

    // 若进入时管理页已可见（例如热重载后状态保留），先把默认标签与高亮块摆好
    if (!adminView.classList.contains('hidden')) {
      switchTab('record');
      scheduleThumb(true);
    }
    window.addEventListener('load', function () {
      if (!adminView.classList.contains('hidden')) scheduleThumb(true);
    });
    setTimeout(function () {
      if (!adminView.classList.contains('hidden')) scheduleThumb(true);
    }, 260);
  }

  /* 自检 / 调试入口：只暴露“构造 JSON”的能力，不影响任何 UI 行为 */
  if (typeof window !== 'undefined') {
    window.__WAGE_EXPORT__ = {
      allRecordsOf: allRecordsOf,
      buildAllJson: buildAllJson,
      jsonSourceNow: jsonSourceNow,
      renderJsonHint: renderJsonHint,
      exportAllJson: exportAllJson,
      chooseModal: chooseModal,
      refreshData: function () {
        if (state.loading) return Promise.resolve();
        state.loaded = false;
        state.error = null;
        return loadData();
      }
    };
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})();
