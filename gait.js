// 歩行解析ロジック（gait_analysis.py の移植）。DOMに依存しない純粋関数。
export let VISIBILITY_THRESHOLD = 0.5;
let ENGINE_NOTE = "MediaPipe Pose Landmarker による動画各フレームの2D推定値";
// 解析エンジンの切り替え（RTMPoseは信頼度の目安が違うため閾値を変える）
export function setEngine(engine) {
  if (engine === "rtmpose") {
    VISIBILITY_THRESHOLD = 0.3;
    ENGINE_NOTE = "RTMPose（Halpe26、人物検出はYOLOX）による動画各フレームの2D推定値。MediaPipe Poseと同じ33点の並びに変換して出力（foot_indexは母趾、visibilityはRTMPoseの信頼度を0〜1に収めた値）。";
  } else {
    VISIBILITY_THRESHOLD = 0.5;
    ENGINE_NOTE = "MediaPipe Pose Landmarker による動画各フレームの2D推定値";
  }
}
export const SKELETON_CONNECTIONS = [
  [11, 13], [13, 15], [12, 14], [14, 16], [11, 12],
  [11, 23], [12, 24], [23, 24], [23, 25], [25, 27],
  [27, 29], [29, 31], [24, 26], [26, 28], [28, 30], [30, 32],
];
export const IDS = {
  left: { shoulder: 11, hip: 23, knee: 25, ankle: 27, heel: 29, foot_index: 31 },
  right: { shoulder: 12, hip: 24, knee: 26, ankle: 28, heel: 30, foot_index: 32 },
};
const SIDES = ["left", "right"];
// 角度の種類と列名（knee/hip は伸展位0°の屈曲角、ankle は背屈を正、limb は足先が前で正）
export const JOINTS = ["knee", "hip", "ankle", "ankle_rf", "mtp", "limb"];
export const JOINT_COL = { knee: "knee_flexion_deg", hip: "hip_flexion_deg", ankle: "ankle_dorsiflexion_deg", ankle_rf: "ankle_rearfoot_deg", mtp: "mtp_extension_deg", limb: "limb_angle_deg" };
export const JOINT_JP = { knee: "膝関節", hip: "股関節", ankle: "足関節", ankle_rf: "足関節（後足部）", mtp: "MTP伸展", limb: "下肢角度（limb angle）" };
// 計算する区間が決まっていて、区間外を補わない値（遊脚期は空欄）
const STRICT_JOINTS = ["ankle_rf", "mtp"];
const col = (s, j) => `${s}_${JOINT_COL[j]}`;
const XY_JOINTS = ["shoulder", "hip", "knee", "ankle"];

const round = (v, d) => { const f = 10 ** d; return Math.round(v * f) / f; };
const isNum = (v) => typeof v === "number" && Number.isFinite(v);

export function angleDegrees(a, b, c) {
  if (!a || !b || !c) return null;
  const ba = [a[0] - b[0], a[1] - b[1]];
  const bc = [c[0] - b[0], c[1] - b[1]];
  const nba = Math.hypot(...ba), nbc = Math.hypot(...bc);
  if (nba < 1e-9 || nbc < 1e-9) return null;
  const cos = (ba[0] * bc[0] + ba[1] * bc[1]) / (nba * nbc);
  const included = (Math.acos(Math.max(-1, Math.min(1, cos))) * 180) / Math.PI;
  return round(180 - included, 2); // 伸展位≈0度
}

function vis(lm) { return lm.visibility ?? 1.0; }

// 足関節：下腿（足関節→膝）と足部（踵→足先）のなす角から90°を引いた値。背屈が正、底屈が負。
export function ankleDorsiflexion(knee, ankle, heel, toe) {
  if (!knee || !ankle || !heel || !toe) return null;
  const a = [knee[0] - ankle[0], knee[1] - ankle[1]], b = [toe[0] - heel[0], toe[1] - heel[1]];
  const na = Math.hypot(...a), nb = Math.hypot(...b);
  if (na < 1e-9 || nb < 1e-9) return null;
  const c = Math.max(-1, Math.min(1, (a[0] * b[0] + a[1] * b[1]) / (na * nb)));
  return round(90 - (Math.acos(c) * 180) / Math.PI, 2);
}
// 下肢角度（limb angle）：股関節→足先の線と画像の鉛直線のなす角。足先が進行方向の前にあれば正、後ろなら負。
// 進行方向 dirAt(i)（1=右, -1=左）を使ってフレームごとに入れる。
export function limbAngles(rows, dirAt) {
  rows.forEach((r, i) => {
    for (const s of SIDES) {
      const hx = r[`_${s}_hip_x`], tx = r[`_${s}_foot_index_x`], hy = r[`_${s}_hip_y`], ty = r[`_${s}_toe_y`];
      r[col(s, "limb")] = isNum(hx) && isNum(tx) && isNum(hy) && isNum(ty) && ty > hy
        ? round((Math.atan2((tx - hx) * dirAt(i), ty - hy) * 180) / Math.PI, 2) : null;
    }
  });
}
export function getPoint(landmarks, id, w, h) {
  const lm = landmarks[id];
  const v = vis(lm);
  if (v != null && v < VISIBILITY_THRESHOLD) return [null, null];
  return [[lm.x * w, lm.y * h], Number(v || 0)];
}

function hipCenter(landmarks, w, h) {
  const pts = [23, 24].map((id) => getPoint(landmarks, id, w, h)[0]).filter(Boolean);
  if (!pts.length) return null;
  return [pts.reduce((s, p) => s + p[0], 0) / pts.length, pts.reduce((s, p) => s + p[1], 0) / pts.length];
}

export function chooseLeadingPose(poses, w, h, direction) {
  if (!poses || !poses.length) return null;
  let best = null, bestVal = -Infinity;
  poses.forEach((pose, i) => {
    const c = hipCenter(pose, w, h) || bodyCenter(pose, w, h);
    if (c && c[0] * direction > bestVal) { bestVal = c[0] * direction; best = i; }
  });
  return best === null ? null : poses[best];
}

// ---------- 対象者の追跡 ----------
// 体幹の中心（両肩・両股の平均）。可視性に関係なく推定位置を使う
export function bodyCenter(pose, w, h) {
  const ids = [11, 12, 23, 24].filter((i) => pose[i] && Number.isFinite(pose[i].x));
  if (!ids.length) return null;
  return [ids.reduce((s, i) => s + pose[i].x * w, 0) / ids.length, ids.reduce((s, i) => s + pose[i].y * h, 0) / ids.length];
}
function bodySize(pose, w, h) { // 肩の中点〜足首の中点の距離（px）
  const m = (a, b) => [((pose[a].x + pose[b].x) / 2) * w, ((pose[a].y + pose[b].y) / 2) * h];
  const s = m(11, 12), a = m(27, 28);
  const d = Math.hypot(s[0] - a[0], s[1] - a[1]);
  return Number.isFinite(d) && d > 1 ? d : h * 0.3;
}
function bboxContains(pose, w, h, x, y, pad = 0.1) {
  const xs = pose.map((p) => p.x * w), ys = pose.map((p) => p.y * h);
  const x0 = Math.min(...xs), x1 = Math.max(...xs), y0 = Math.min(...ys), y1 = Math.max(...ys);
  const px = (x1 - x0) * pad, py = (y1 - y0) * pad;
  return x >= x0 - px && x <= x1 + px && y >= y0 - py && y <= y1 + py;
}
// 指定した点（タップ位置）の人。骨格の範囲にタップ位置が入っているか、体幹中心のすぐ近くの人だけを選ぶ
// （その人が検出されていないフレームで、別の人を選ばないため）
export function choosePoseAtPoint(poses, w, h, x, y) {
  let best = null, bestD = Infinity;
  for (const p of poses || []) {
    const c = bodyCenter(p, w, h);
    if (!c) continue;
    const d = Math.hypot(c[0] - x, c[1] - y) / bodySize(p, w, h);
    const inside = bboxContains(p, w, h, x, y, 0);
    if (!inside && d > 0.12) continue;
    const score = d - (inside ? 1 : 0);
    if (score < bestD) { bestD = score; best = p; }
  }
  return best;
}
// フレームをまたいで同じ人を追い続ける。見失ったフレームは null（他の人に乗り換えない）。
// 1秒以上見失ったら、その時点の進行方向で先頭の人を選び直す。
export class TargetTracker {
  constructor(w, h, fps) { this.w = w; this.h = h; this.fps = fps; this.state = null; this.seed = null; this.lost = 0; this.reacquired = 0; }
  seedPoint(x, y) { this.seed = [x, y]; this.state = null; }
  step(poses, frame, dir) {
    const w = this.w, h = this.h;
    poses = poses || [];
    if (!this.state) {
      let p = null;
      if (this.seed) { p = choosePoseAtPoint(poses, w, h, this.seed[0], this.seed[1]); if (p) this.seed = null; }
      else p = chooseLeadingPose(poses, w, h, dir);
      if (p) this._set(p, frame, [0, 0]);
      return p;
    }
    // 前回の骨格を移動量だけずらした予測と、各候補の主要関節（肩・股・膝・足首）の平均距離で比べる
    const st = this.state, df = frame - st.frame || 1, gap = Math.abs(df);
    const gate = Math.max(0.1 * st.size, 0.02 * w) * (1 + 0.05 * (gap - 1));
    let best = null, bestD = Infinity;
    for (const p of poses) {
      const d = poseDistance(p, st.pose, st.v, df, w, h);
      if (d < bestD) { bestD = d; best = p; }
    }
    if (best && bestD <= gate) {
      const c = bodyCenter(best, w, h);
      const v = [0.5 * st.v[0] + 0.5 * ((c[0] - st.c[0]) / df), 0.5 * st.v[1] + 0.5 * ((c[1] - st.c[1]) / df)];
      this._set(best, frame, v, st.size);
      return best;
    }
    this.lost++;
    if (gap > this.fps) { // 1秒以上見失った → 選び直し
      this.state = null;
      const p = this.step(poses, frame, dir);
      if (p) this.reacquired++;
      return p;
    }
    return null;
  }
  _set(p, frame, v, prevSize) {
    const size = bodySize(p, this.w, this.h);
    this.state = { pose: p, c: bodyCenter(p, this.w, this.h), v, frame, size: prevSize ? 0.8 * prevSize + 0.2 * size : size };
  }
}
// 左右ペア（肩・股・膝・足首）。横からの映像では左右の取り違えが起きやすいため、
// ペアごとに「そのまま」と「左右入れ替え」の近いほうで距離を測る。体幹（肩・股）を重めにする。
const TRACK_PAIRS = [[11, 12, 2], [23, 24, 2], [25, 26, 1], [27, 28, 1]];
function poseDistance(p, last, v, df, w, h) {
  const d = (a, b) => (p[a] && last[b] ? Math.hypot(p[a].x * w - (last[b].x * w + v[0] * df), p[a].y * h - (last[b].y * h + v[1] * df)) : NaN);
  let s = 0, n = 0;
  for (const [a, b, wt] of TRACK_PAIRS) {
    const straight = (d(a, a) + d(b, b)) / 2, swapped = (d(a, b) + d(b, a)) / 2;
    const m = Math.min(straight, swapped);
    if (Number.isFinite(m)) { s += m * wt; n += wt; }
  }
  return n ? s / n : Infinity;
}
// 全フレームの候補から対象者を選ぶ。
// 指定なし：最初の2秒で人数が最も多いフレームで進行方向の先頭の人を選び、そこから前後両方向に追跡。
// タップ指定あり：指定フレームでタップ位置に近い人を選び、そこから前後に追跡。
export function trackAll(cands, w, h, fps, dirAt, seed = null) {
  const n = cands.length, sel = new Array(n).fill(null);
  let start;
  if (seed) start = Math.min(n - 1, Math.max(0, seed.frame));
  else {
    start = -1; let most = 0;
    for (let i = 0; i < Math.min(n, Math.round(fps * 2)); i++) if ((cands[i] || []).length > most) { most = cands[i].length; start = i; }
    if (start < 0) start = cands.findIndex((c) => c && c.length);
  }
  if (start < 0) return { sel, lost: 0, reacquired: 0, seeded: false };
  const fwd = new TargetTracker(w, h, fps);
  if (seed) fwd.seedPoint(seed.x * w, seed.y * h);
  let first = fwd.step(cands[start], start, dirAt(start));
  for (let k = 1; !first && k < fps && start + 1 < n; k++) { start += 1; first = fwd.step(cands[start], start, dirAt(start)); }
  sel[start] = first;
  const bwd = new TargetTracker(w, h, fps);
  if (fwd.state) bwd.state = { ...fwd.state };
  for (let i = start + 1; i < n; i++) sel[i] = fwd.step(cands[i], i, dirAt(i));
  for (let i = start - 1; i >= 0; i--) sel[i] = bwd.step(cands[i], i, dirAt(i));
  return { sel, lost: fwd.lost + bwd.lost, reacquired: fwd.reacquired + bwd.reacquired, seeded: !!seed };
}
// 対象者の骨盤中心が最初の進行方向に最も進んだフレーム（往復の折り返し点）
export function turnFrameFromSelection(sel, w, h, dir1, fps) {
  const xs = sel.map((p) => (p ? (hipCenter(p, w, h) || bodyCenter(p, w, h) || [null])[0] : null));
  const sm = smoothSeries(xs, fps);
  if (!sm) return null;
  let best = 0;
  sm.forEach((x, i) => { if (x * dir1 > sm[best] * dir1) best = i; });
  // 端の場合は折り返しなし
  if (best < fps * 0.5 || best > sm.length - 1 - fps * 0.5) return null;
  const peak = sm[best] * dir1, after = Math.min(...sm.slice(best).map((x) => x * dir1));
  return peak - after > w * 0.05 ? best : null;
}

// 出力列（Pythonの行dictのキー順に合わせる）
export function exportColumns() {
  const cols = ["frame", "time_seconds", "timestamp_ms", "image_width_px", "image_height_px"];
  for (const s of SIDES) {
    for (const j of XY_JOINTS) for (const a of ["x_norm", "y_norm", "x_px", "y_px", "visibility"]) cols.push(`${s}_${j}_${a}`);
    cols.push(`${s}_hip_flexion_deg`, `${s}_knee_flexion_deg`, `${s}_ankle_dorsiflexion_deg`, `${s}_ankle_rearfoot_deg`, `${s}_mtp_extension_deg`, `${s}_heel_rise_cm`, `${s}_heel_rise_pct_foot`, `${s}_limb_angle_deg`);
    for (const a of ["x_norm", "y_norm", "x_px", "y_px"]) cols.push(`${s}_mtp_est_${a}`);
    for (const a of ["x_norm", "y_norm", "x_px", "y_px"]) cols.push(`${s}_heel_${a}`);
    for (const a of ["x_norm", "y_norm", "x_px", "y_px"]) cols.push(`${s}_foot_index_${a}`);
  }
  return cols;
}

export function buildRow(frameIndex, fps, timestampMs, w, h, pose) {
  const row = { frame: frameIndex, time_seconds: round(frameIndex / fps, 4), timestamp_ms: timestampMs, image_width_px: w, image_height_px: h };
  for (const s of SIDES) {
    const id = IDS[s];
    if (pose) {
      for (const j of [...XY_JOINTS, "heel", "foot_index"]) {
        const lm = pose[id[j]];
        row[`${s}_${j}_x_norm`] = round(lm.x, 6);
        row[`${s}_${j}_y_norm`] = round(lm.y, 6);
        row[`${s}_${j}_x_px`] = round(lm.x * w, 2);
        row[`${s}_${j}_y_px`] = round(lm.y * h, 2);
        row[`${s}_${j}_visibility`] = lm.visibility != null ? round(lm.visibility, 4) : null;
      }
      const [sh, shv] = getPoint(pose, id.shoulder, w, h);
      const [hp, hpv] = getPoint(pose, id.hip, w, h);
      const [kn, knv] = getPoint(pose, id.knee, w, h);
      const [an, anv] = getPoint(pose, id.ankle, w, h);
      const [ft, ftv] = getPoint(pose, id.foot_index, w, h);
      row[`${s}_hip_flexion_deg`] = angleDegrees(sh, hp, kn);
      row[`${s}_knee_flexion_deg`] = angleDegrees(hp, kn, an);
      const [hl] = getPoint(pose, id.heel, w, h);
      row[`${s}_ankle_dorsiflexion_deg`] = ankleDorsiflexion(kn, an, hl, ft);
      row[`${s}_limb_angle_deg`] = null; // 進行方向が決まってから limbAngles() で入れる
      row[`${s}_ankle_rearfoot_deg`] = null; // 立脚期が決まってから rearfootAngles() で入れる
      row[`${s}_mtp_extension_deg`] = null; row[`${s}_heel_rise_cm`] = null; row[`${s}_heel_rise_pct_foot`] = null;
      row[`_${s}_knee_x`] = kn ? kn[0] : null;
      row[`_${s}_knee_y`] = kn ? kn[1] : null;
      // 可視性0.5未満は空欄（Python版と同じ上書き）
      row[`${s}_shoulder_visibility`] = shv;
      row[`${s}_hip_visibility`] = hpv;
      row[`${s}_knee_visibility`] = knv;
      row[`${s}_ankle_visibility`] = anv;
      row[`_${s}_foot_index_x`] = ft ? ft[0] : null;
      row[`_${s}_foot_index_visibility`] = ftv;
      row[`_${s}_hip_x`] = hp ? hp[0] : null;
      row[`_${s}_hip_y`] = hp ? hp[1] : null;
      row[`_${s}_ankle_x`] = an ? an[0] : null;
      row[`_${s}_ankle_y`] = an ? an[1] : null;
      const [he] = getPoint(pose, id.heel, w, h);
      row[`_${s}_heel_x`] = he ? he[0] : null;
      row[`_${s}_heel_y`] = he ? he[1] : null;
      row[`_${s}_toe_y`] = ft ? ft[1] : null;
    } else {
      row[`${s}_hip_flexion_deg`] = null;
      row[`${s}_knee_flexion_deg`] = null;
      row[`${s}_ankle_dorsiflexion_deg`] = null;
      row[`${s}_ankle_rearfoot_deg`] = null;
      row[`${s}_mtp_extension_deg`] = null; row[`${s}_heel_rise_cm`] = null; row[`${s}_heel_rise_pct_foot`] = null;
      row[`${s}_limb_angle_deg`] = null;
      row[`_${s}_foot_index_x`] = null;
      row[`_${s}_foot_index_visibility`] = null;
      row[`_${s}_hip_x`] = null;
    }
  }
  return row;
}

// pandas: interpolate(method="linear", limit_direction="both")
export function interpolateBoth(values) {
  const v = values.map((x) => (isNum(x) ? x : NaN));
  const valid = [];
  v.forEach((x, i) => { if (!Number.isNaN(x)) valid.push(i); });
  if (!valid.length) return v;
  const out = v.slice();
  for (let i = 0; i < valid[0]; i++) out[i] = v[valid[0]];
  const last = valid[valid.length - 1];
  for (let i = last + 1; i < v.length; i++) out[i] = v[last];
  for (let k = 0; k < valid.length - 1; k++) {
    const a = valid[k], b = valid[k + 1];
    for (let i = a + 1; i < b; i++) out[i] = v[a] + ((v[b] - v[a]) * (i - a)) / (b - a);
  }
  return out;
}

const pyRound = (x) => { // Pythonのround（偶数丸め）
  const f = Math.floor(x), d = x - f;
  if (Math.abs(d - 0.5) < 1e-12) return f % 2 === 0 ? f : f + 1;
  return Math.round(x);
};

export function contactFrames(values, fps, width, direction) {
  const n = values.length;
  const filled = interpolateBoth(values);
  if (n < 3 || !filled.every((x) => Number.isFinite(x))) return [];
  const win = Math.max(3, pyRound(fps * 0.12) | 1);
  const half = Math.floor(win / 2);
  const smooth = filled.map((_, i) => {
    let s = 0, c = 0;
    for (let j = Math.max(0, i - half); j <= Math.min(n - 1, i + (win - 1 - half)); j++) { s += filled[j]; c++; }
    return s / c;
  });
  const sign = direction >= 0 ? 1 : -1;
  const fwd = smooth.map((x) => x * sign);
  const minGap = Math.max(3, Math.trunc(fps * 0.5));
  const radius = Math.max(minGap, Math.trunc(fps * 0.45));
  const prominence = width * 0.02;
  const excl = Math.max(1, Math.floor(minGap / 3));
  const cand = [];
  for (let i = 1; i < n - 1; i++) {
    if (fwd[i] < fwd[i - 1] || fwd[i] < fwd[i + 1]) continue;
    const L = Math.max(0, i - radius), R = Math.min(n, i + radius + 1);
    let localMin = Infinity, any = false;
    for (let j = L; j < R; j++) if (Math.abs(j - i) >= excl) { any = true; if (fwd[j] < localMin) localMin = fwd[j]; }
    if (!any) continue;
    if (fwd[i] - localMin >= prominence) cand.push([i, fwd[i] - localMin]);
  }
  cand.sort((a, b) => b[1] - a[1]);
  const sel = [];
  for (const [f] of cand) if (sel.every((k) => Math.abs(f - k) >= minGap)) sel.push(f);
  return sel.sort((a, b) => a - b);
}

function interp(x, xp, fp) {
  if (x <= xp[0]) return fp[0];
  if (x >= xp[xp.length - 1]) return fp[fp.length - 1];
  let k = 0;
  while (xp[k + 1] < x) k++;
  const t = (x - xp[k]) / (xp[k + 1] - xp[k]);
  return fp[k] + t * (fp[k + 1] - fp[k]);
}

export function normalizedCycles(rows, side, fps, width) {
  const hipX = rows.map((r) => r[`_${side}_hip_x`]).filter(isNum);
  const direction = hipX.length > 1 ? hipX[hipX.length - 1] - hipX[0] : 1.0;
  const events = contactFrames(rows.map((r) => r[`_${side}_foot_index_x`]), fps, width, direction);
  const cycles = [];
  for (let k = 0; k < events.length - 1; k++) if (events[k + 1] - events[k] >= fps * 0.5) cycles.push([events[k], events[k + 1]]);
  if (!cycles.length) {
    throw new Error(`${side === "left" ? "左" : "右"}側の足の接地を2回以上検出できず、1歩行周期を作れませんでした。全身と足先が見える横向きの動画を使い、動画の前後に歩行中の区間を含めてください。`);
  }
  const phase = Array.from({ length: 101 }, (_, i) => i);
  const cycleData = phase.map((p) => ({ gait_cycle_percent: p }));
  for (const s of SIDES) for (const joint of JOINTS) {
    const series = rows.map((r) => r[col(s, joint)]);
    const mats = cycles.map(([a, b]) => {
      if (STRICT_JOINTS.includes(joint)) return normalize101Strict(series.slice(a, b + 1));
      const seg = interpolateBoth(series.slice(a, b + 1));
      if (seg.length < 2 || seg.every(Number.isNaN)) return phase.map(() => NaN);
      const xp = seg.map((_, o) => (100 * o) / (seg.length - 1));
      return phase.map((p) => interp(p, xp, seg));
    });
    phase.forEach((p) => {
      const vals = mats.map((m) => m[p]).filter((x) => !Number.isNaN(x));
      cycleData[p][`${s}_${joint}_mean_deg`] = vals.length ? vals.reduce((x, y) => x + y, 0) / vals.length : null;
    });
  }
  const r3 = (x) => round(x, 3);
  const eventsTable = cycles.map(([a, b], i) => ({
    side, cycle: i + 1, start_contact_frame: a, start_time_seconds: r3(a / fps),
    next_contact_frame: b, next_contact_time_seconds: r3(b / fps), cycle_duration_seconds: r3((b - a) / fps),
  }));
  return { cycleData, events: eventsTable };
}

export function chooseCycleSide(rows) {
  const score = (s) => rows.reduce((t, r) => t + (isNum(r[`_${s}_foot_index_visibility`]) ? r[`_${s}_foot_index_visibility`] : 0), 0) / rows.length;
  return score("right") > score("left") ? "right" : "left";
}

export function notesTable(cycleSide, nCycles, perCycleRef = null) {
  const rows = [
    ["内容", ENGINE_NOTE],
    ["角度の定義", "膝・股関節とも、伸展位を約0度とする屈曲方向の角度（度）。股関節は肩-股-膝の2D角度から算出。"],
    ["欠損値", `ランドマークが見えない、または可視性が${VISIBILITY_THRESHOLD}未満の場合は空欄`],
    ["歩行周期", `${cycleSide}足の足先位置の前方極値から接地を推定し、連続する接地間を0〜100%に正規化。検出周期数: ${nCycles}。接地タイミングは推定値です。`],
    ["座標", "関節点ごとに画像内の正規化X/Y（0〜1）とピクセルX/Yを記録。画像左上が(0,0)、右下方向へ値が増加します。visibilityは推定可視性です。"],
    ["注意", "横からの単眼動画による推定であり、臨床測定・診断には使用できません。撮影角度、隠れ、衣服、左右の重なり等で誤差が生じます。"],
  ];
  if (perCycleRef) rows[3] = ["歩行周期", perCycleNote(perCycleRef) + ` 検出周期数: ${nCycles}。`];
  return rows;
}

// ---------- 一歩行周期ごとの解析（踵・つま先の最下点による周期の開始） ----------
// 基準足が対側足より前にある区間で、最も前に出た（前方位置が最大に達した最初の）時点の踵とつま先の高さを比べ、
// 踵が低ければ踵、つま先が低ければつま先の上下座標が最下点に達した最初のフレームを周期の開始とする。
// 画像座標はyが下向きに増えるので、「低い」「最下点」はyが大きいことを意味する。
function smoothSeries(values, fps) {
  const v = interpolateBoth(values);
  if (!v.length || !v.every(Number.isFinite)) return null;
  const win = Math.max(3, pyRound(fps * 0.12) | 1), half = Math.floor(win / 2), n = v.length;
  return v.map((_, i) => {
    let s = 0, c = 0;
    for (let j = Math.max(0, i - half); j <= Math.min(n - 1, i + half); j++) { s += v[j]; c++; }
    return s / c;
  });
}
export const LOWEST_TOLERANCE_RATIO = 0.003; // 最下点の判定幅（画像の高さに対する比）

export function heelToeContacts(rows, refSide, direction, fps, height) {
  const oth = refSide === "left" ? "right" : "left";
  const S = (k) => smoothSeries(rows.map((r) => r[k]), fps);
  const rHx = S(`_${refSide}_heel_x`), rTx = S(`_${refSide}_foot_index_x`);
  const rHy = S(`_${refSide}_heel_y`), rTy = S(`_${refSide}_toe_y`);
  const rawHy = interpolateBoth(rows.map((r) => r[`_${refSide}_heel_y`])), rawTy = interpolateBoth(rows.map((r) => r[`_${refSide}_toe_y`]));
  const oHx = S(`_${oth}_heel_x`), oTx = S(`_${oth}_foot_index_x`);
  if (!rHx || !rTx || !rHy || !rTy || !oHx || !oTx) return [];
  const n = rows.length, dir = direction >= 0 ? 1 : -1;
  const posR = rHx.map((x, i) => ((x + rTx[i]) / 2) * dir);
  const posO = oHx.map((x, i) => ((x + oTx[i]) / 2) * dir);
  const minLen = Math.max(3, Math.round(fps * 0.1));
  const segs = [];
  let st = -1;
  for (let i = 0; i <= n; i++) {
    const f = i < n && posR[i] > posO[i];
    if (f && st < 0) st = i;
    if (!f && st >= 0) { if (i - st >= minLen) segs.push([st, i - 1]); st = -1; }
  }
  const tol = height * LOWEST_TOLERANCE_RATIO;
  const tolX = height * LOWEST_TOLERANCE_RATIO;
  const out = [];
  for (const [a, b] of segs) {
    // 「最も前に出た時点」＝前方位置が区間の最大値に最初に達したフレーム（立脚中は足が止まるため最初の到達点を使う）
    let pmax = -Infinity;
    for (let i = a; i <= b; i++) pmax = Math.max(pmax, posR[i]);
    let peak = a;
    for (let i = a; i <= b; i++) if (posR[i] >= pmax - tolX) { peak = i; break; }
    // 踵とつま先の高さは、それぞれの床の高さ（この区間で最も低い位置）からの浮き上がりで比べる
    // （踵の点は足底より上にあるため、画像上の高さをそのまま比べると、足底が着いた時点でつま先のほうが低く見える）
    let hFloor = -Infinity, tFloor = -Infinity;
    for (let i = a; i <= b; i++) { hFloor = Math.max(hFloor, rHy[i]); tFloor = Math.max(tFloor, rTy[i]); }
    let hy = 0, ty = 0, c = 0;
    for (let i = Math.max(a, peak - 2); i <= Math.min(b, peak + 2); i++) { hy += hFloor - rHy[i]; ty += tFloor - rTy[i]; c++; }
    const type = hy / c <= ty / c ? "heel" : "toe";
    const y = type === "heel" ? rHy : rTy;
    let ymax = -Infinity;
    for (let i = a; i <= b; i++) ymax = Math.max(ymax, y[i]);
    let frame = a;
    for (let i = a; i <= b; i++) if (y[i] >= ymax - tol) { frame = i; break; }
    // 平滑化による遅れを補正：平滑化前の座標で、同じ高さに最初に達したフレームまでさかのぼる
    const raw = type === "heel" ? rawHy : rawTy, half = Math.floor(Math.max(3, pyRound(fps * 0.12) | 1) / 2);
    for (let i = Math.max(a, frame - half); i <= frame; i++) if (Number.isFinite(raw[i]) && raw[i] >= ymax - tol) { frame = i; break; }
    // 区間の端（動画の最初・最後で途切れた区間）は除外
    if (a === 0 || b === n - 1) continue;
    out.push({ frame, type, front_start: a, front_end: b, most_forward: peak });
  }
  return out;
}

// 値のない区間を補わずに0〜100%へそろえる（前後のフレームが両方とも値を持つところだけ直線で補間）。
// 後足部の足関節角度のように、計算する区間が決まっている値に使う。
function normalize101Strict(series) {
  const v = series.map((x) => (isNum(x) ? x : NaN)), n = v.length;
  return Array.from({ length: 101 }, (_, p) => {
    if (n < 2) return NaN;
    const x = (p / 100) * (n - 1), i0 = Math.floor(x), i1 = Math.min(n - 1, i0 + 1), t = x - i0;
    if (Number.isNaN(v[i0]) || Number.isNaN(v[i1])) return t < 1e-9 && !Number.isNaN(v[i0]) ? v[i0] : NaN;
    return v[i0] + (v[i1] - v[i0]) * t;
  });
}
function normalize101(series) {
  const phase = Array.from({ length: 101 }, (_, i) => i);
  const seg = interpolateBoth(series);
  if (seg.length < 2 || seg.every(Number.isNaN)) return phase.map(() => NaN);
  const xp = seg.map((_, o) => (100 * o) / (seg.length - 1));
  return phase.map((p) => interp(p, xp, seg));
}

export function perCycleAnalysis(rows, refSide, direction, fps, height, segments = null) {
  // segments: [{a, b, dir, label}]（往復のとき）。片道は全体を1区間とする
  const segs = segments || [{ a: 0, b: rows.length - 1, dir: direction, label: "片道" }];
  const contacts = [], cycles = [];
  for (const sg of segs) {
    const sub = rows.slice(sg.a, sg.b + 1);
    const cs = heelToeContacts(sub, refSide, sg.dir, fps, height).map((c) => ({ ...c, frame: c.frame + sg.a, segment: sg.label }));
    contacts.push(...cs);
    for (let k = 0; k < cs.length - 1; k++) {
      const a = cs[k].frame, b = cs[k + 1].frame, dur = (b - a) / fps;
      if (dur < 0.5 || dur > 5) continue;
      cycles.push({ a, b, type: cs[k].type, nextType: cs[k + 1].type, segment: sg.label });
    }
  }
  if (!cycles.length) {
    throw new Error(`${refSide === "left" ? "左" : "右"}足を基準にした歩行周期を検出できませんでした。踵とつま先が見える真横からの動画で、基準足が2回以上接地する区間を含めてください。`);
  }
  const keys = [];
  for (const s of SIDES) for (const j of JOINTS) keys.push([s, j]);
  const r3 = (x) => round(x, 3), r2 = (x) => (Number.isFinite(x) ? round(x, 2) : null);
  const typeJ = (t) => (t === "heel" ? "踵" : "つま先");
  const list = cycles.map((c, idx) => {
    const norm = Array.from({ length: 101 }, (_, p) => ({ cycle: idx + 1, segment: c.segment, gait_cycle_percent: p }));
    const summary = {
      cycle: idx + 1, segment: c.segment, reference_side: refSide, start_contact: typeJ(c.type),
      start_frame: c.a, start_time_seconds: r3(c.a / fps), end_frame: c.b, end_time_seconds: r3(c.b / fps),
      cycle_duration_seconds: r3((c.b - c.a) / fps),
    };
    let det = 0;
    for (let i = c.a; i <= c.b; i++) if (rows[i].left_knee_flexion_deg != null || rows[i].right_knee_flexion_deg != null) det++;
    summary.detected_frames_percent = round((100 * det) / (c.b - c.a + 1), 1);
    for (const [s, j] of keys) {
      const raw = rows.slice(c.a, c.b + 1).map((r) => r[col(s, j)]);
      const nv = STRICT_JOINTS.includes(j) ? normalize101Strict(raw) : normalize101(raw);
      nv.forEach((v, p) => (norm[p][`${s}_${j}_deg`] = Number.isNaN(v) ? null : v));
      const valid = raw.filter(isNum);
      const mx = valid.length ? Math.max(...valid) : NaN, mn = valid.length ? Math.min(...valid) : NaN;
      summary[`${s}_${j}_max_deg`] = r2(mx);
      summary[`${s}_${j}_min_deg`] = r2(mn);
      summary[`${s}_${j}_range_deg`] = r2(mx - mn);
    }
    return { summary, norm, a: c.a, b: c.b };
  });
  const cycleData = meanOfNorms(list.map((c) => c.norm));
  const events = list.map((c) => ({
    side: refSide, cycle: c.summary.cycle, start_contact_frame: c.a, start_time_seconds: c.summary.start_time_seconds,
    next_contact_frame: c.b, next_contact_time_seconds: c.summary.end_time_seconds, cycle_duration_seconds: c.summary.cycle_duration_seconds,
    start_contact: c.summary.start_contact, segment: c.summary.segment,
  }));
  return { list, cycleData, events, contacts };
}

export const SUMMARY_COLUMNS = (() => {
  const c = ["cycle", "segment", "reference_side", "start_contact", "start_frame", "start_time_seconds", "end_frame", "end_time_seconds", "cycle_duration_seconds", "detected_frames_percent"];
  c.push("stance_percent", "swing_percent", "stride_length_cm", "step_length_cm", "tla_deg", "tla_timing_percent", "preswing_max_pf_ankle_deg", "preswing_max_pf_rearfoot_deg", "preswing_max_mtp_extension_deg", "preswing_max_heel_rise_cm", "preswing_max_heel_rise_pct_foot");
  for (const s of SIDES) for (const j of JOINTS) c.push(`${s}_${j}_max_deg`, `${s}_${j}_min_deg`, `${s}_${j}_range_deg`);
  return c;
})();
export const NORM_COLUMNS = ["cycle", "segment", "gait_cycle_percent", ...SIDES.flatMap((s) => JOINTS.map((j) => `${s}_${j}_deg`))];

export function perCycleNote(refSide) {
  return `${refSide === "left" ? "左" : "右"}足を基準足とし、基準足が対側足より前にある区間で最も前に出た時点の踵とつま先の高さ（それぞれの床の高さからの浮き上がり。踵の点が足底より上にある分を打ち消す）を比較。踵が低ければ踵、つま先が低ければつま先の上下座標が最下点（画像の高さの${LOWEST_TOLERANCE_RATIO * 100}%以内）に最初に達したフレームを周期の開始とし、次の開始までを1周期（0〜100%）とした。座標は移動平均で平滑化。`;
}

// 周期別の正規化データの平均（従来の正規化グラフと同じ列名）
export function meanOfNorms(norms) {
  return Array.from({ length: 101 }, (_, p) => {
    const o = { gait_cycle_percent: p };
    for (const s of SIDES) for (const j of JOINTS) {
      const vals = norms.map((n) => n[p][`${s}_${j}_deg`]).filter(isNum);
      o[`${s}_${j}_mean_deg`] = vals.length ? vals.reduce((x, y) => x + y, 0) / vals.length : null;
    }
    return o;
  });
}

// ---------- 往復歩行 ----------
// 解析中（オンライン）に折り返しを見つけて、先頭の人物を選ぶ向きを切り替える
export class TurnTracker {
  constructor(dir1, dir2, width) { this.dir1 = dir1; this.dir2 = dir2; this.dir = dir1; this.width = width; this.max = -Infinity; this.maxFrame = null; this.turnFrame = null; }
  update(frame, pose, w, h) {
    if (this.dir2 == null || this.turnFrame != null || !pose) return;
    const c = hipCenter(pose, w, h);
    if (!c) return;
    const p = c[0] * this.dir1;
    if (p > this.max) { this.max = p; this.maxFrame = frame; }
    else if (this.max - p > this.width * 0.05) { this.turnFrame = this.maxFrame; this.dir = this.dir2; }
  }
}
// 折り返し点の前後で、骨盤中心の水平速度が歩行速度の30%未満の区間（＋0.2秒）を方向転換として除外
export function roundTripSegments(rows, turnFrame, dir1, dir2, fps) {
  const n = rows.length;
  const hx = smoothSeries(rows.map((r) => {
    const a = r._left_hip_x, b = r._right_hip_x;
    return isNum(a) && isNum(b) ? (a + b) / 2 : isNum(a) ? a : isNum(b) ? b : null;
  }), fps);
  if (!hx) return null;
  const v = hx.map((x, i) => Math.abs((hx[Math.min(n - 1, i + 1)] - hx[Math.max(0, i - 1)]) * fps / 2));
  const far = v.filter((_, i) => Math.abs(i - turnFrame) > fps);
  const ref = far.length ? far.slice().sort((a, b) => a - b)[Math.floor(far.length / 2)] : 0;
  const thr = ref * 0.3, margin = Math.round(fps * 0.2);
  // 折り返し点に最も近い「遅い」フレームから広げる（折り返し点自体の速度がノイズで高い場合に備える）
  let c0 = turnFrame;
  for (let d = 0; d <= Math.round(fps); d++) {
    if (turnFrame - d >= 0 && v[turnFrame - d] < thr) { c0 = turnFrame - d; break; }
    if (turnFrame + d < n && v[turnFrame + d] < thr) { c0 = turnFrame + d; break; }
  }
  let s = c0, e = c0;
  while (s > 0 && v[s - 1] < thr) s--;
  while (e < n - 1 && v[e + 1] < thr) e++;
  s = Math.max(0, s - margin); e = Math.min(n - 1, e + margin);
  const segs = [];
  if (s - 1 >= 1) segs.push({ a: 0, b: s - 1, dir: dir1, label: "往路" });
  if (e + 1 <= n - 2) segs.push({ a: e + 1, b: n - 1, dir: dir2, label: "復路" });
  return { segments: segs, turnStart: s, turnEnd: e, turnFrame };
}
export function roundTripNote(dir1) {
  const d = (x) => (x > 0 ? "右" : "左");
  return `往復（${d(dir1)}へ→${d(-dir1)}へ）。骨盤中心が${d(dir1)}方向に最も進んだ時点を折り返し点とし、その前後で骨盤中心の水平速度が歩行時の中央値の30%未満の区間に前後0.2秒を加えた範囲を方向転換として除外。往路・復路それぞれで歩行周期を検出し、方向転換をまたぐ周期は作らない。複数人が映る場合、往路は${d(dir1)}方向、復路は${d(-dir1)}方向で先頭の人物を追跡。`;
}

// ---------- 出力用の座標の原点 ----------
// lt=左上（MediaPipe標準：右・下が正）、lb=左下（右・上が正）、rb=右下（左・上が正）
export const ORIGINS = { lt: "左上", lb: "左下", rb: "右下" };
export function originNote(origin) {
  const t = { lt: "画像の左上が(0,0)。xは右へ、yは下へ行くほど大きくなる（MediaPipeの標準）", lb: "画像の左下が(0,0)。xは右へ、yは上へ行くほど大きくなる", rb: "画像の右下が(0,0)。xは左へ、yは上へ行くほど大きくなる" }[origin] || "";
  return `関節点ごとに画像内の正規化X/Y（0〜1）とピクセルX/Yを記録。${t}。角度・距離の計算は原点の設定に関係なく同じ。visibilityは推定可視性。`;
}
export function exportRowsWithOrigin(rows, origin, w, h) {
  if (!origin || origin === "lt") return rows;
  const flipX = origin === "rb", flipY = origin === "lb" || origin === "rb";
  return rows.map((r) => {
    const o = { ...r };
    for (const k of Object.keys(r)) {
      const v = r[k];
      if (v == null || typeof v !== "number") continue;
      if (flipX && k.endsWith("_x_norm")) o[k] = round(1 - v, 6);
      else if (flipX && k.endsWith("_x_px")) o[k] = round(w - v, 2);
      else if (flipY && k.endsWith("_y_norm")) o[k] = round(1 - v, 6);
      else if (flipY && k.endsWith("_y_px")) o[k] = round(h - v, 2);
    }
    return o;
  });
}

// ---------- 光刺激の検出 ----------
// 指定した範囲の平均輝度（0〜255）から、光が点いた瞬間（立ち上がり）を検出する。
// 基準（消灯）＝下位10%の値、振幅＝最大値−基準。振幅が12未満なら光なしとみなす。
// 50%を超えたら点灯、30%を下回ったら消灯（ヒステリシス）。点灯の開始は、立ち上がりをさかのぼって
// 「基準＋max(振幅の15%, 消灯時のばらつき×3)」を最初に超えたフレームとする。
export function detectLightEvents(vals, fps, f0 = 0) {
  const n = vals.length;
  if (!n) return { events: [], on: [], info: null };
  const sorted = vals.slice().sort((a, b) => a - b);
  const base = sorted[Math.floor(n * 0.1)], peak = sorted[n - 1], amp = peak - base;
  const offVals = vals.filter((v) => v <= base + amp * 0.2);
  const mean = offVals.reduce((s, v) => s + v, 0) / Math.max(1, offVals.length);
  const sd = Math.sqrt(offVals.reduce((s, v) => s + (v - mean) ** 2, 0) / Math.max(1, offVals.length));
  const info = { base: round(base, 1), peak: round(peak, 1), amplitude: round(amp, 1) };
  const on = new Array(n).fill(0);
  if (amp < 12) return { events: [], on, info: { ...info, note: "明るさの変化が小さく、光刺激を検出できませんでした" } };
  const thrOn = base + amp * 0.5, thrOff = base + amp * 0.3, thrStart = base + Math.max(amp * 0.15, sd * 3);
  const events = [];
  let state = false, cur = null;
  for (let i = 0; i < n; i++) {
    if (!state && vals[i] >= thrOn) {
      let s = i;
      while (s > 0 && vals[s - 1] >= thrStart && (events.length === 0 || s - 1 > events[events.length - 1]._off)) s--;
      cur = { _on: s, _peak: vals[i] }; state = true;
    } else if (state) {
      cur._peak = Math.max(cur._peak, vals[i]);
      if (vals[i] < thrOff) { cur._off = i; events.push(cur); state = false; cur = null; }
    }
  }
  if (state) { cur._off = null; events.push(cur); }
  const r3 = (x) => round(x, 3);
  const out = events.map((e, k) => {
    const endIdx = e._off == null ? n : e._off;
    for (let i = e._on; i < endIdx; i++) on[i] = 1;
    const onF = e._on + f0, offF = e._off == null ? null : e._off + f0;
    return {
      event: k + 1, onset_frame: onF, onset_time_seconds: r3(onF / fps),
      offset_frame: offF, offset_time_seconds: offF == null ? null : r3(offF / fps),
      duration_seconds: offF == null ? null : r3((offF - onF) / fps), peak_brightness: round(e._peak, 1),
    };
  });
  return { events: out, on, info: { ...info, threshold_on: round(thrOn, 1), threshold_start: round(thrStart, 1) } };
}
export const LIGHT_COLUMNS = ["event", "onset_frame", "onset_time_seconds", "offset_frame", "offset_time_seconds", "duration_seconds", "peak_brightness"];
export const LIGHT_NOTE = "指定した範囲の平均輝度（0.299R+0.587G+0.114B、0〜255）をフレームごとに計算。下位10%の値を消灯時の基準、最大値との差を振幅とし、振幅の50%を超えたら点灯と判定（30%を下回ったら消灯）。点灯の開始フレームは、立ち上がりをさかのぼって基準＋max(振幅の15%, 消灯時のばらつき×3)を最初に超えたフレーム。時刻の精度は1フレーム（30fpsで約33ms、60fpsで約17ms）。";

// ---------- 時間距離因子 ----------
// 換算係数（cm/px）：膝がほぼ伸びた（屈曲10°未満）フレームの股関節〜足関節の長さ（px）の中央値を、
// 入力した転子果長（cm）に対応させる。該当フレームが少なければ長さの上位10%の値を使う。
export function legScale(rows, legCm) {
  if (!(legCm > 0)) return null;
  const straight = [], all = [];
  for (const r of rows) for (const s of SIDES) {
    const hx = r[`_${s}_hip_x`], hy = r[`_${s}_hip_y`], ax = r[`_${s}_ankle_x`], ay = r[`_${s}_ankle_y`];
    if (![hx, hy, ax, ay].every(isNum)) continue;
    const L = Math.hypot(hx - ax, hy - ay);
    all.push(L);
    const k = r[`${s}_knee_flexion_deg`];
    if (isNum(k) && k < 10) straight.push(L);
  }
  if (!all.length) return null;
  const med = (a) => { const b = a.slice().sort((x, y) => x - y); return b[Math.floor(b.length / 2)]; };
  let px, method;
  if (straight.length >= 10) { px = med(straight); method = `膝屈曲10°未満の${straight.length}フレームの中央値`; }
  else { const b = all.slice().sort((x, y) => x - y); px = b[Math.floor(b.length * 0.9)]; method = "全フレームの上位10%の値（膝が伸びたフレームが少ないため）"; }
  return { cmPerPx: legCm / px, legPx: round(px, 1), legCm, method };
}

// つま先離地：その足の周期内で、足先の前方速度（平滑化後）が最も遅い時点（立脚中）以降、
// 遊脚の最大前方速度の15%を初めて超えたフレームを目安に、平滑化前の座標で
// 立脚中の足先位置から（画像幅の0.25%以上）前に動き出した最初のフレームとする。
function toeOff(toeX, rawToe, a, b, dir, w) {
  const v = [];
  for (let i = a; i <= b; i++) v.push(((toeX[Math.min(b, i + 1)] - toeX[Math.max(a, i - 1)]) / 2) * dir);
  const vmax = Math.max(...v);
  if (!(vmax > 0)) return null;
  const firstPart = Math.max(1, Math.floor(v.length * 0.7));
  let m = 0;
  for (let i = 0; i < firstPart; i++) if (v[i] < v[m]) m = i;
  let to = null;
  for (let i = m; i < v.length; i++) if (v[i] > 0.15 * vmax) { to = a + i; break; }
  if (to == null) return null;
  const near = [];
  for (let i = Math.max(a, a + m - 2); i <= Math.min(b, a + m + 2); i++) if (Number.isFinite(rawToe[i])) near.push(rawToe[i]);
  if (!near.length) return to;
  near.sort((x, y) => x - y);
  const plant = near[Math.floor(near.length / 2)], tol = Math.max(2, w * 0.0025);
  for (let i = Math.max(a + m, to - 6); i <= Math.min(b, to + 6); i++) if (Number.isFinite(rawToe[i]) && (rawToe[i] - plant) * dir > tol) return i;
  return to;
}
export function spatioTemporal(rows, segments, fps, height, scale) {
  const S = (k) => smoothSeries(rows.map((r) => r[k]), fps);
  const series = {};
  for (const s of SIDES) series[s] = {
    heel: S(`_${s}_heel_x`), toe: S(`_${s}_foot_index_x`),
    rawHeel: interpolateBoth(rows.map((r) => r[`_${s}_heel_x`])), rawToe: interpolateBoth(rows.map((r) => r[`_${s}_foot_index_x`])),
  };
  // 接地した足の位置：接地フレームから3フレーム先までの平滑化前の座標の中央値
  const planted = (arr, f) => {
    const v = [];
    for (let i = f; i <= Math.min(arr.length - 1, f + 3); i++) if (Number.isFinite(arr[i])) v.push(arr[i]);
    if (!v.length) return NaN;
    v.sort((x, y) => x - y); return v[Math.floor(v.length / 2)];
  };
  const W = rows.length && rows[0].image_width_px ? rows[0].image_width_px : 1920;
  const hipC = smoothSeries(rows.map((r) => {
    const a = r._left_hip_x, b = r._right_hip_x;
    return isNum(a) && isNum(b) ? (a + b) / 2 : isNum(a) ? a : isNum(b) ? b : null;
  }), fps);
  const cm = (px) => (scale && isNum(px) ? round(px * scale.cmPerPx, 1) : null);
  const r1 = (x) => (isNum(x) ? round(x, 1) : null), r3 = (x) => (isNum(x) ? round(x, 3) : null);
  const cycles = [], contacts = { left: [], right: [] }, speeds = [];
  for (const sg of segments) {
    const sub = rows.slice(sg.a, sg.b + 1);
    for (const s of SIDES) {
      const cs = heelToeContacts(sub, s, sg.dir, fps, height).map((c) => ({ ...c, frame: c.frame + sg.a, segment: sg.label }));
      contacts[s].push(...cs);
      const oth = s === "left" ? "right" : "left";
      for (let k = 0; k < cs.length - 1; k++) {
        const a = cs[k].frame, b = cs[k + 1].frame, dur = (b - a) / fps;
        if (dur < 0.5 || dur > 5 || !series[s].toe) continue;
        const to = toeOff(series[s].toe, series[s].rawToe, a, b, sg.dir, W);
        const stance = to == null ? null : (100 * (to - a)) / (b - a);
        const stride = (planted(series[s].rawHeel, b) - planted(series[s].rawHeel, a)) * sg.dir;
        const step = (planted(series[s].rawHeel, a) - planted(series[oth].rawHeel, a)) * sg.dir;
        // TLA：立脚期（接地〜つま先離地）の limb angle の最小値（最も後ろ）を正の値で表す
        const la = rows.slice(a, b + 1).map((r) => r[col(s, "limb")]);
        const stanceEnd = to == null ? la.length - 1 : Math.max(0, to - a - 1); // つま先離地の直前まで
        let mi = -1;
        la.forEach((x, i) => { if (i <= stanceEnd && isNum(x) && (mi < 0 || x < la[mi])) mi = i; });
        const lmax = la.filter(isNum).length ? Math.max(...la.filter(isNum)) : null;
        cycles.push({
          side: s, segment: sg.label, start_contact: cs[k].type === "heel" ? "踵" : "つま先",
          start_frame: a, start_time_seconds: r3(a / fps), end_frame: b, cycle_time_seconds: r3(dur),
          toe_off_frame: to, stance_percent: r1(stance), swing_percent: stance == null ? null : r1(100 - stance),
          stride_length_cm: cm(Number.isFinite(stride) ? stride : null), step_length_cm: cm(Number.isFinite(step) ? step : null),
          tla_deg: mi >= 0 ? r1(-la[mi]) : null, tla_timing_percent: mi >= 0 ? r1((100 * mi) / (b - a)) : null,
          max_forward_limb_angle_deg: r1(lmax),
        });
      }
    }
    // 歩行速度：区間内の最初の接地から最後の接地までの骨盤中心の移動
    const all = [...contacts.left, ...contacts.right].filter((c) => c.segment === sg.label).map((c) => c.frame);
    if (hipC && all.length >= 2) {
      const a = Math.min(...all), b = Math.max(...all);
      if (b - a >= fps * 0.5) speeds.push({ segment: sg.label, frames: b - a, px: Math.abs(hipC[b] - hipC[a]), dt: (b - a) / fps });
    }
  }
  cycles.sort((x, y) => x.start_frame - y.start_frame || (x.side < y.side ? -1 : 1));
  const mean = (arr) => { const v = arr.filter(isNum); return v.length ? v.reduce((x, y) => x + y, 0) / v.length : null; };
  const per = {};
  for (const s of SIDES) {
    const c = cycles.filter((x) => x.side === s);
    per[s] = {
      n: c.length, cycle_time_seconds: r3(mean(c.map((x) => x.cycle_time_seconds))), stance_percent: r1(mean(c.map((x) => x.stance_percent))),
      swing_percent: r1(mean(c.map((x) => x.swing_percent))), stride_length_cm: r1(mean(c.map((x) => x.stride_length_cm))),
      step_length_cm: r1(mean(c.map((x) => x.step_length_cm))), tla_deg: r1(mean(c.map((x) => x.tla_deg))),
      tla_timing_percent: r1(mean(c.map((x) => x.tla_timing_percent))),
    };
  }
  const totalPx = speeds.reduce((t, x) => t + x.px, 0), totalT = speeds.reduce((t, x) => t + x.dt, 0);
  const cyc = mean([per.left.cycle_time_seconds, per.right.cycle_time_seconds]);
  const summary = {
    speed_m_per_s: scale && totalT > 0 ? round((totalPx * scale.cmPerPx) / 100 / totalT, 3) : null,
    speed_px_per_s: totalT > 0 ? round(totalPx / totalT, 1) : null,
    cadence_steps_per_min: cyc ? r1(120 / cyc) : null,
    stance_ratio_right_left: per.left.stance_percent && per.right.stance_percent ? round(per.right.stance_percent / per.left.stance_percent, 3) : null,
    left: per.left, right: per.right,
    segments: speeds.map((x) => ({ segment: x.segment, speed_m_per_s: scale ? round((x.px * scale.cmPerPx) / 100 / x.dt, 3) : null, seconds: round(x.dt, 2) })),
  };
  return { cycles, summary, scale, contacts };
}
export const ST_COLUMNS = ["side", "segment", "start_contact", "start_frame", "start_time_seconds", "end_frame", "cycle_time_seconds", "toe_off_frame", "stance_percent", "swing_percent", "stride_length_cm", "step_length_cm", "tla_deg", "tla_timing_percent", "max_forward_limb_angle_deg", "foot_flat_frame", "preswing_start_frame", "preswing_max_pf_ankle_deg", "preswing_max_pf_rearfoot_deg", "rearfoot_offset_deg", "preswing_max_mtp_extension_deg", "preswing_max_heel_rise_cm", "preswing_max_heel_rise_pct_foot"];
export const ST_NOTE = "接地：各足について、その足が対側足より前にある区間で最も前に出た時点の踵とつま先の高さを比べ、低いほうの上下座標が最下点に達した最初のフレーム。つま先離地：周期内で足先の前方速度が最も遅い時点以降、遊脚の最大前方速度の15%を超える付近で、立脚中の足先位置から画像幅の0.25%以上前に動き出した最初のフレーム。立脚期割合＝（つま先離地−接地）／周期時間×100。ストライド長＝同じ足の連続する接地間の踵の水平移動量。ステップ長＝その足の接地時の、対側の踵からの水平距離（いずれも接地から3フレームの平滑化前の座標の中央値を使用）。歩行速度＝区間内の最初の接地から最後の接地までの骨盤中心の水平移動量／時間（往復は往路・復路の合計）。ケイデンス＝120／歩行周期（左右平均）。長さはピクセルを、膝屈曲10°未満のフレームの股関節〜足関節の長さ（中央値）と入力した転子果長の比で換算。TLA：立脚期（接地〜つま先離地）の下肢角度（股関節〜足先の線と鉛直線の角度、足先が前で正）の最小値の符号を反転した値。足関節角度：下腿（膝〜足関節）と足部（踵〜足先）のなす角−90°（背屈が正、中間位の個人差は補正していない）。画像の鉛直・水平を基準にしているため、カメラの傾きや進行方向に対する角度で誤差が出る。";

// ---------- 骨格の補正（外れ値・介助者による引っ張りの除去） ----------
// 1) 時間方向：各関節の位置を、前後1〜3フレームの対称な平均（等速の動きを打ち消す）の中央値から予測し、
//    予測からのずれが体の大きさの4%かつ、その関節のずれのばらつき（中央絶対偏差）の4倍を超えた点を外れ値とする。
// 2) 体の形：体幹（肩〜股）±20%、大腿（股〜膝）・下腿（膝〜足関節）±15%、足部（踵〜足先）±35%の長さの変化と、
//    横から見て重なるはずの左右の股・左右の肩の離れ（中央値＋体の大きさの8%超）を調べ、
//    崩れた部分に最も多く関わっている関節を誤推定とする（介助者の手や体に引っ張られた関節を見つける）。
// 3) 誤推定とした点は、肩・股は0.5秒以内、膝から下は0.25秒以内なら前後から直線で補い、それより長ければ欠損とする。
const CORR_IDS = [11, 12, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32];
const CORR_NAMES = { 11: "左肩", 12: "右肩", 23: "左股", 24: "右股", 25: "左膝", 26: "右膝", 27: "左足関節", 28: "右足関節", 29: "左踵", 30: "右踵", 31: "左足先", 32: "右足先" };
const BONES = [[11, 23, 0.2], [12, 24, 0.2], [23, 25, 0.15], [24, 26, 0.15], [25, 27, 0.15], [26, 28, 0.15], [29, 31, 0.35], [30, 32, 0.35]];
const PAIRS = [[23, 24], [11, 12]];
function medianOf(a) { const b = a.filter(Number.isFinite).sort((x, y) => x - y); return b.length ? b[Math.floor(b.length / 2)] : NaN; }

export function correctPoses(sel, w, h, fps) {
  const n = sel.length, thrVis = VISIBILITY_THRESHOLD;
  // 補間する最大の長さ：体幹（肩・股）は動きがなめらかなので0.5秒、膝から下は0.25秒
  const gapFor = (id) => Math.max(1, Math.round(fps * ([11, 12, 23, 24].includes(id) ? 0.5 : 0.25)));
  const P = {};
  for (const id of CORR_IDS) P[id] = sel.map((p) => (p && p[id] && (p[id].visibility ?? 1) >= thrVis ? [p[id].x * w, p[id].y * h] : null));
  const bodySize = medianOf(sel.map((p) => {
    if (!p) return NaN;
    const m = (a, b) => [((p[a].x + p[b].x) / 2) * w, ((p[a].y + p[b].y) / 2) * h];
    const s = m(11, 12), a = m(27, 28); return Math.hypot(s[0] - a[0], s[1] - a[1]);
  })) || h * 0.5;
  const bad = {};
  // 1) 時間方向の外れ
  for (const id of CORR_IDS) {
    bad[id] = new Array(n).fill(false);
    const res = new Array(n).fill(NaN);
    for (let i = 0; i < n; i++) {
      if (!P[id][i]) continue;
      const px = [], py = [];
      for (let k = 1; k <= 3; k++) if (P[id][i - k] && P[id][i + k]) { px.push((P[id][i - k][0] + P[id][i + k][0]) / 2); py.push((P[id][i - k][1] + P[id][i + k][1]) / 2); }
      if (px.length < 2) continue;
      res[i] = Math.hypot(P[id][i][0] - medianOf(px), P[id][i][1] - medianOf(py));
    }
    const mad = medianOf(res);
    const thr = Math.max(0.04 * bodySize, 4 * 1.4826 * (mad || 0));
    for (let i = 0; i < n; i++) if (res[i] > thr) bad[id][i] = true;
  }
  // 2) 体の形の崩れ
  const len = (a, b, i) => (P[a][i] && P[b][i] ? Math.hypot(P[a][i][0] - P[b][i][0], P[a][i][1] - P[b][i][1]) : NaN);
  const okFrame = (i, ids) => ids.every((id) => !bad[id][i]);
  const refBone = BONES.map(([a, b]) => medianOf(sel.map((_, i) => (okFrame(i, [a, b]) ? len(a, b, i) : NaN))));
  const refPair = PAIRS.map(([a, b]) => medianOf(sel.map((_, i) => (okFrame(i, [a, b]) ? len(a, b, i) : NaN))));
  // 左右の股・肩のどちらがずれたかを決めるため、反対側の体節（股なら両肩の中点、肩なら両股の中点）からの
  // いつもの位置（中央値）とのずれを使う
  const anchorOf = { 23: [11, 12], 24: [11, 12], 11: [23, 24], 12: [23, 24] };
  const offset = (id, i) => {
    const [a, b] = anchorOf[id];
    if (!P[id][i] || !P[a][i] || !P[b][i]) return null;
    return [P[id][i][0] - (P[a][i][0] + P[b][i][0]) / 2, P[id][i][1] - (P[a][i][1] + P[b][i][1]) / 2];
  };
  const refOff = {};
  for (const id of [11, 12, 23, 24]) {
    const ok = sel.map((_, i) => (okFrame(i, [id, ...anchorOf[id]]) ? offset(id, i) : null));
    refOff[id] = [medianOf(ok.map((o) => (o ? o[0] : NaN))), medianOf(ok.map((o) => (o ? o[1] : NaN)))];
  }
  const offDev = (id, i) => { const o = offset(id, i); return o ? Math.hypot(o[0] - refOff[id][0], o[1] - refOff[id][1]) : 0; };
  let shapeFlags = 0;
  for (let i = 0; i < n; i++) {
    const items = [];
    BONES.forEach(([a, b, tol], k) => {
      const L = len(a, b, i);
      if (!(refBone[k] > 0) || !Number.isFinite(L)) return;
      const ex = Math.abs(L / refBone[k] - 1) - tol;
      if (ex > 0) items.push({ ids: [a, b], ex: ex / tol });
    });
    PAIRS.forEach(([a, b], k) => {
      const L = len(a, b, i), lim = (refPair[k] || 0) + 0.08 * bodySize;
      if (!(Number.isFinite(L) && L > lim)) return;
      const da = offDev(a, i), db = offDev(b, i);
      const ids = da > db * 1.5 ? [a] : db > da * 1.5 ? [b] : [a, b];
      items.push({ ids, ex: (L - lim) / (0.08 * bodySize) });
    });
    if (!items.length) continue;
    shapeFlags++;
    let guard = 0;
    while (items.length && guard++ < 6) {
      const score = {};
      for (const it of items) for (const id of it.ids) score[id] = (score[id] || 0) + 1 + it.ex;
      const worst = Number(Object.entries(score).sort((x, y) => y[1] - x[1])[0][0]);
      bad[worst][i] = true;
      for (let k = items.length - 1; k >= 0; k--) if (items[k].ids.includes(worst)) items.splice(k, 1);
    }
  }
  // 3) 補間または欠損
  const out = sel.map((p) => (p ? p.map((l) => ({ ...l })) : null));
  const corrected = new Array(n).fill(0), correctedNames = Array.from({ length: n }, () => []);
  let filled = 0, removed = 0;
  for (const id of CORR_IDS) {
    let i = 0;
    while (i < n) {
      if (!(bad[id][i] && P[id][i])) { i++; continue; }
      let j = i;
      while (j + 1 < n && bad[id][j + 1]) j++;
      const prev = i - 1, next = j + 1;
      const ok = (k) => k >= 0 && k < n && P[id][k] && !bad[id][k];
      for (let k = i; k <= j; k++) {
        if (!out[k] || !P[id][k]) continue;
        if (j - i + 1 <= gapFor(id) && ok(prev) && ok(next)) {
          const t = (k - prev) / (next - prev);
          out[k][id] = { ...out[k][id], x: (P[id][prev][0] + (P[id][next][0] - P[id][prev][0]) * t) / w, y: (P[id][prev][1] + (P[id][next][1] - P[id][prev][1]) * t) / h, visibility: Math.max(thrVis, 0.6), corrected: true };
          filled++;
        } else {
          out[k][id] = { ...out[k][id], visibility: 0, corrected: true };
          removed++;
        }
        corrected[k]++; correctedNames[k].push(CORR_NAMES[id]);
      }
      i = j + 1;
    }
  }
  return { poses: out, corrected, correctedNames, stats: { filled, removed, frames: corrected.filter((c) => c > 0).length, shapeFlags } };
}
export const CORRECTION_NOTE = "骨格の補正：(1) 各関節の位置を前後1〜3フレームの対称な平均の中央値から予測し、予測からのずれが体の大きさの4%かつその関節のずれの中央絶対偏差の4倍を超えた点、(2) 体幹±20%・大腿±15%・下腿±15%・足部±35%の長さの変化、または横から見て重なるはずの左右の股・肩の離れ（中央値＋体の大きさの8%超）があったフレームで、崩れに最も多く関わる関節を誤推定とした（左右の股・肩のどちらがずれたかは、反対側の体節の中点からのいつもの位置とのずれで判断）。誤推定の点は、肩・股は0.5秒以内、膝から下は0.25秒以内なら前後から直線で補間し、それより長い場合は欠損とした。corrected_points列はそのフレームで補正した関節の数、corrected_joints列はその関節名。";

// ---------- 足関節角度（後足部：MTPを除いた版） ----------
// 下腿（膝→足関節）と足部（踵→推定MTP「M」）のなす角−90°（背屈＋／底屈−、今の足関節角度と同じ向き）。
// M：Mid Stance（立脚期の17〜50%）の踵→足先の線上で踵から73%の位置の中央値を、その歩の床上の固定点とする。
// 計算区間：Mが床の上にあるとみなせる区間＝フットフラット（推定Mが床上の位置に下りたフレーム、つま先接地なら接地時）〜つま先離地の直前。遊脚期は空欄。
// 補正：Mid Stanceでの「今の足関節角度−後足部の角度」の中央値を周期ごとに足し、Mid Stanceで両者がそろうようにする
// （踵の点が足底より上にある分などのずれを打ち消す）。
// Pre Swing：反対側の足の接地〜その足のつま先離地（反対側の接地が見つからなければ立脚期の最後の17%）。最大底屈角＝その区間の最小値。
export const MTP_RATIO = 0.73;
export function rearfootAngles(rows, st, fps) {
  const n = rows.length;
  const med = (a) => { const b = a.filter(Number.isFinite).sort((x, y) => x - y); return b.length ? b[Math.floor(b.length / 2)] : NaN; };
  const W = rows.length && rows[0].image_width_px ? rows[0].image_width_px : 1920, H = rows.length && rows[0].image_height_px ? rows[0].image_height_px : 1080;
  for (const c of st.cycles) {
    const s = c.side, oth = s === "left" ? "right" : "left";
    const a = c.start_frame, to = c.toe_off_frame;
    c.foot_flat_frame = null; c.preswing_start_frame = null; c.preswing_max_pf_ankle_deg = null; c.preswing_max_pf_rearfoot_deg = null; c.rearfoot_offset_deg = null;
    c.preswing_max_mtp_extension_deg = null; c.preswing_max_heel_rise_cm = null; c.preswing_max_heel_rise_pct_foot = null;
    if (to == null || to - a < 4) continue;
    const L = to - a;
    const g = (i, k) => (i >= 0 && i < n && isNum(rows[i][k]) ? rows[i][k] : NaN);
    const heel = (i) => [g(i, `_${s}_heel_x`), g(i, `_${s}_heel_y`)];
    const toe = (i) => [g(i, `_${s}_foot_index_x`), g(i, `_${s}_toe_y`)];
    const mEst = (i) => { const h = heel(i), t = toe(i); return [h[0] + MTP_RATIO * (t[0] - h[0]), h[1] + MTP_RATIO * (t[1] - h[1])]; };
    const ms0 = a + Math.round(0.17 * L), ms1 = a + Math.round(0.5 * L);
    const msF = []; for (let i = ms0; i <= ms1; i++) msF.push(i);
    const M = [med(msF.map((i) => mEst(i)[0])), med(msF.map((i) => mEst(i)[1]))];
    const footLen = med(msF.map((i) => { const h = heel(i), t = toe(i); return Math.hypot(t[0] - h[0], t[1] - h[1]); }));
    if (!Number.isFinite(M[0]) || !Number.isFinite(M[1]) || !(footLen > 0)) continue;
    // フットフラット：推定Mが床上の位置（M）の高さに足長の6%以内まで下りた最初のフレーム
    let ff = ms0;
    for (let i = a; i <= ms0; i++) { const m = mEst(i); if (Number.isFinite(m[1]) && m[1] >= M[1] - 0.06 * footLen) { ff = i; break; } }
    c.foot_flat_frame = ff;
    const raw = (i) => {
      const k = [g(i, `_${s}_knee_x`), g(i, `_${s}_knee_y`)], an = [g(i, `_${s}_ankle_x`), g(i, `_${s}_ankle_y`)], h = heel(i);
      if (![...k, ...an, ...h].every(Number.isFinite)) return null;
      return ankleDorsiflexion(k, an, h, M);
    };
    const diffs = msF.map((i) => { const r = raw(i), cur = rows[i][`${s}_ankle_dorsiflexion_deg`]; return r != null && isNum(cur) ? cur - r : NaN; });
    const off = med(diffs);
    const offset = Number.isFinite(off) ? off : 0;
    c.rearfoot_offset_deg = Number.isFinite(off) ? round(off, 2) : null;
    // MTP伸展角：「踵→M」と「M→足先」のなす角（足趾に対して後足部が持ち上がる向きを正）。Mid Stanceの中央値を0°とする。
    // 踵の挙上量：Mid Stanceの踵の高さ（中央値）からの上昇。転子果長があればcm、足長に対する%も出す。
    const toeDir = Math.sign(med(msF.map((i) => toe(i)[0] - heel(i)[0]))) || 1;
    const mtpRaw = (i) => {
      const h = heel(i), t = toe(i);
      if (![...h, ...t].every(Number.isFinite)) return null;
      const r = [M[0] - h[0], M[1] - h[1]], u = [t[0] - M[0], t[1] - M[1]];
      if (Math.hypot(...r) < 1e-6 || Math.hypot(...u) < 1e-6) return null;
      return (Math.atan2(u[0] * r[1] - u[1] * r[0], u[0] * r[0] + u[1] * r[1]) * 180 / Math.PI) * toeDir;
    };
    const mtpRef = med(msF.map((i) => { const v = mtpRaw(i); return v == null ? NaN : v; }));
    // 足の形のチェック：踵がMより後ろ・足先がMより前にあり、踵〜M・M〜足先の長さがMid Stanceから大きく変わっていないこと。
    // 遊脚に入ったフレームや、脚が交差して足の点を取り違えたフレームでは、角度が折り返して±180°近くになるため除く。
    const fd = (() => { const v = [med(msF.map((i) => toe(i)[0] - heel(i)[0])), med(msF.map((i) => toe(i)[1] - heel(i)[1]))]; const L0 = Math.hypot(...v) || 1; return [v[0] / L0, v[1] / L0]; })();
    const hmRef = med(msF.map((i) => { const h = heel(i); return Math.hypot(M[0] - h[0], M[1] - h[1]); }));
    const mtRef = med(msF.map((i) => { const t = toe(i); return Math.hypot(t[0] - M[0], t[1] - M[1]); }));
    const footOk = (i) => {
      const h = heel(i), t = toe(i);
      if (![...h, ...t].every(Number.isFinite)) return false;
      const behind = (M[0] - h[0]) * fd[0] + (M[1] - h[1]) * fd[1], ahead = (t[0] - M[0]) * fd[0] + (t[1] - M[1]) * fd[1];
      const hm = Math.hypot(M[0] - h[0], M[1] - h[1]), mt = Math.hypot(t[0] - M[0], t[1] - M[1]);
      return behind > 0.2 * footLen && ahead > 0 && hm > 0.7 * hmRef && hm < 1.3 * hmRef && mt > 0.5 * mtRef && mt < 1.6 * mtRef;
    };
    const wrap = (d) => { let x = d; while (x > 180) x -= 360; while (x <= -180) x += 360; return x; };
    const heelRef = med(msF.map((i) => heel(i)[1]));
    const cmPerPx = st.scale ? st.scale.cmPerPx : null;
    for (let i = ff; i <= to - 1; i++) {
      const ok = footOk(i);
      const r = ok ? raw(i) : null;
      rows[i][`${s}_ankle_rearfoot_deg`] = r == null ? null : round(r + offset, 2);
      const m = ok ? mtpRaw(i) : null;
      const md = m == null || !Number.isFinite(mtpRef) ? null : wrap(m - mtpRef);
      rows[i][`${s}_mtp_extension_deg`] = md == null || md < -20 || md > 80 ? null : round(md, 2); // ありうる範囲外は除く
      const hy = heel(i)[1];
      if (ok && Number.isFinite(hy) && Number.isFinite(heelRef)) {
        const rise = heelRef - hy;
        rows[i][`${s}_heel_rise_pct_foot`] = round((100 * rise) / footLen, 1);
        rows[i][`${s}_heel_rise_cm`] = cmPerPx ? round(rise * cmPerPx, 2) : null;
      }
      rows[i][`${s}_mtp_est_x_px`] = round(M[0], 2); rows[i][`${s}_mtp_est_y_px`] = round(M[1], 2);
      rows[i][`${s}_mtp_est_x_norm`] = round(M[0] / W, 6); rows[i][`${s}_mtp_est_y_norm`] = round(M[1] / H, 6);
    }
    // Pre Swing：反対側の接地（立脚期の30%以降〜つま先離地）から
    const oc = (st.contacts && st.contacts[oth] || []).map((x) => x.frame).find((f) => f > a + 0.3 * L && f < to);
    const ps0 = oc != null ? oc : a + Math.round(0.83 * L);
    c.preswing_start_frame = ps0;
    const minOf = (k) => { let m = null; for (let i = ps0; i <= to - 1; i++) { const v = rows[i][k]; if (isNum(v) && (m == null || v < m)) m = v; } return m; };
    c.preswing_max_pf_ankle_deg = minOf(`${s}_ankle_dorsiflexion_deg`);
    c.preswing_max_pf_rearfoot_deg = minOf(`${s}_ankle_rearfoot_deg`);
    const maxOf = (k) => { let m = null; for (let i = ps0; i <= to - 1; i++) { const v = rows[i][k]; if (isNum(v) && (m == null || v > m)) m = v; } return m; };
    c.preswing_max_mtp_extension_deg = maxOf(`${s}_mtp_extension_deg`);
    c.preswing_max_heel_rise_cm = maxOf(`${s}_heel_rise_cm`);
    c.preswing_max_heel_rise_pct_foot = maxOf(`${s}_heel_rise_pct_foot`);
  }
  const mean = (arr) => { const v = arr.filter(isNum); return v.length ? round(v.reduce((x, y) => x + y, 0) / v.length, 1) : null; };
  for (const s of SIDES) {
    const cs = st.cycles.filter((x) => x.side === s);
    st.summary[s].preswing_max_pf_ankle_deg = mean(cs.map((x) => x.preswing_max_pf_ankle_deg));
    st.summary[s].preswing_max_pf_rearfoot_deg = mean(cs.map((x) => x.preswing_max_pf_rearfoot_deg));
    st.summary[s].preswing_max_mtp_extension_deg = mean(cs.map((x) => x.preswing_max_mtp_extension_deg));
    st.summary[s].preswing_max_heel_rise_cm = mean(cs.map((x) => x.preswing_max_heel_rise_cm));
    st.summary[s].preswing_max_heel_rise_pct_foot = mean(cs.map((x) => x.preswing_max_heel_rise_pct_foot));
  }
}
export const REARFOOT_NOTE = "足関節角度（後足部、ankle_rearfoot_deg）：下腿（膝〜足関節）と足部（踵〜推定MTP「M」）のなす角−90°（背屈＋／底屈−）。MはMid Stance（立脚期の17〜50%）の踵〜足先の線上で踵から73%の位置の中央値とし、その歩のあいだ床上に固定された点とみなした。計算はMが床の上にあるとみなせる区間（推定Mが床上の高さに足長の6%以内まで下りたフレーム〜つま先離地の直前）のみで、それ以外は空欄。周期ごとに、Mid Stanceでの「足関節角度（従来）−後足部の角度」の中央値を足して、Mid Stanceで両者がそろうよう補正した（rearfoot_offset_deg）。Pre Swing＝反対側の足の接地〜その足のつま先離地（見つからなければ立脚期の最後の17%）。最大底屈角＝Pre Swing中の最小値（負の値が底屈）。mtp_est列は推定Mの位置。MTP伸展角（mtp_extension_deg）：「踵〜M」の線と「M〜足先」の線のなす角で、足趾に対して後足部が持ち上がる向きを正とし、Mid Stanceの中央値を0°とした（足趾が床についていれば、踵がMを軸に持ち上がった角度と同じ）。踵の挙上量：Mid Stanceの踵の高さ（中央値）からの上昇量で、heel_rise_pct_footは足長（踵〜足先の距離）に対する%、heel_rise_cmは転子果長で換算したcm（未入力なら空欄）。いずれも後足部の角度と同じ区間（フットフラット〜つま先離地の直前）のみ計算。踵がMより後ろ・足先がMより前にない、または踵〜M・M〜足先の長さがMid Stanceから大きく変わったフレーム（遊脚に入った、左右の足の点を取り違えたなど）と、MTP伸展角が−20〜80°の範囲外のフレームは、後足部の角度・MTP伸展角・踵挙上量とも空欄。Pre Swingでの最大値を周期ごとに出力。";
