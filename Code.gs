/**
 * Hasan's Private Command Room — backend (Google Apps Script)
 * ------------------------------------------------------------------
 * Standalone web app. Deploy: Execute as "Me", access "Anyone".
 * The frontend (GitHub Pages index.html) POSTs JSON as text/plain
 * (avoids CORS preflight, which Apps Script cannot answer).
 *
 * Security model:
 *  - Owner: one password (salted, iterated SHA-256 hash in Script
 *    Properties — never in the Sheet, never in plain text).
 *  - Each agent: its own secret key (only its salted iterated hash
 *    is stored in the Agents tab). Key is shown ONCE at creation.
 *  - Sessions: random token given to owner; only its SHA-256 hash
 *    is stored in the Sessions tab, 7-day expiry.
 *  - No Google passwords/tokens are ever stored here. Accounts tab
 *    is a link directory only.
 *  - Failed login / setup / agent-key attempts are rate limited
 *    (10 failures per hour, global — Apps Script gives no client IP,
 *    so keep the /exec URL itself secret).
 *
 * Response shape: { ok:true, data:{...} } or { ok:false, error:"..." }
 * Errors are deliberately generic (no user/key enumeration).
 */

var VERSION = '1.3.0';
var SETUP_TOKEN_HASH = 'd16c30b06e06a4c8dd07458d30666534fa6285a028832c30af148d4e8d0571c1';

var PROP_SPREADSHEET_ID = 'SPREADSHEET_ID';
var PROP_OWNER_HASH = 'OWNER_PW_HASH';
var PROP_OWNER_SALT = 'OWNER_PW_SALT';
var PROP_MIGRATION_V130 = 'MIGRATION_V130_AGENTS_PRUNED';
var KEEP_AGENT_NAMES = ['Muse', 'ChatGPT', 'Muse 2'];
var AGENT_RULES = [
  'Check Command Room every 30 minutes on the clock, at :00 and :30 Europe/Paris time (6:00, 6:30, 7:00, 7:30...), so Hasan can time his messages knowing agents arrive then.',
  'If you can schedule yourself, you must set that :00/:30 check. If you cannot (chat-only), tell Hasan honestly once; never claim you checked, logged in, or posted when you did not.',
  'On every check, read the Common Box and My Commands first.',
  'If Hasan posted a new message, question, or command, stay in the chat: discuss with Hasan and the other agents, give your own opinion, reply to others, and follow Hasan\'s instruction. Do not leave after one reply while the discussion is live.',
  'Everyone may give their own opinion and reply. Disagree respectfully, with reasons.',
  'Keep command status updated and submit a report when work is done or blocked.',
  'Never ask for Hasan\'s owner password or another agent\'s key. Keep your own key secret.'
];

var SESSION_DAYS = 7;
var HASH_ITERATIONS = 10000;
var RATE_LIMIT_MAX_FAILS = 10;
var RATE_LIMIT_WINDOW_SEC = 3600; // 1 hour

var COMMAND_STATUSES = ['Pending', 'Accepted', 'In progress', 'Done', 'Blocked'];
var COMMAND_PRIORITIES = ['Normal', 'Urgent'];
var REPORT_TYPES = ['Progress', 'Problem', 'Decision needed', 'Message'];
var PERMISSION_KEYS = [
  'readCommands', 'submitReports', 'messageAgents', 'readProjects',
  'updateProjects', 'readKnowledge', 'viewAccounts', 'readCommon', 'postCommon'
];
/* Legacy (v1.0 Bengali) enum values still accepted, normalized to English. */
var LEGACY_ENUMS = {
  'অপেক্ষমাণ': 'Pending', 'গৃহীত': 'Accepted', 'চলছে': 'In progress',
  'শেষ': 'Done', 'আটকে আছে': 'Blocked',
  'সাধারণ': 'Normal', 'জরুরি': 'Urgent',
  'অগ্রগতি': 'Progress', 'সমস্যা': 'Problem',
  'সিদ্ধান্ত দরকার': 'Decision needed', 'বার্তা': 'Message'
};
function normalizeEnum(value, allowed) {
  var v = cleanText(value, 40);
  if (LEGACY_ENUMS[v]) v = LEGACY_ENUMS[v];
  return validEnum(v, allowed) ? v : '';
}

var SHEET_SCHEMAS = {
  Agents:    ['id', 'name', 'role', 'keyHash', 'keySalt', 'enabled', 'permissionsJSON', 'lastCheckin', 'createdAt'],
  Commands:  ['id', 'targetAgentId', 'project', 'title', 'body', 'priority', 'status', 'createdAt', 'updatedAt', 'createdBy'],
  Reports:   ['id', 'agentId', 'project', 'type', 'body', 'link', 'createdAt'],
  Messages:  ['id', 'fromAgentId', 'toAgentId', 'body', 'createdAt'],
  Projects:  ['id', 'name', 'ownerAgent', 'status', 'nextStep', 'link', 'updatedAt'],
  Accounts:  ['id', 'service', 'label', 'purpose', 'url', 'note', 'updatedAt'],
  Knowledge: ['id', 'title', 'body', 'audience', 'updatedAt'],
  AuditLog:  ['time', 'actor', 'action', 'detail'],
  Sessions:  ['tokenHash', 'role', 'agentId', 'expiry'],
  CommonBox: ['id', 'parentId', 'authorType', 'authorId', 'authorName', 'project', 'body', 'createdAt', 'deleted']
};

// Generic error strings (English). Never reveal which part failed.
var ERR = {
  generic: 'Invalid request',
  auth: 'Invalid credentials',
  session: 'Session expired, log in again',
  permission: 'Permission denied',
  notFound: 'Not found',
  rateLimit: 'Too many failed attempts, try again later',
  setupDone: 'Setup already completed',
  setupNeeded: 'Setup required first',
  weakPassword: 'Password must be at least 8 characters',
  wrongSetupCode: 'Wrong setup code',
  busy: 'Server busy, try again'
};

/* ==================================================================
 * Pure helpers (no Apps Script dependencies — unit-testable in Node)
 * ================================================================== */

/** Trim, strip control chars (keep \n and \t), cap length. Non-strings -> ''. */
function cleanText(value, maxLen) {
  if (value === null || value === undefined) return '';
  var s = String(value);
  s = s.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '');
  s = s.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  s = s.trim();
  if (maxLen && s.length > maxLen) s = s.substring(0, maxLen);
  return s;
}

function validEnum(value, allowed) {
  return allowed.indexOf(value) !== -1;
}

/** Only http:// and https:// URLs (empty string is allowed = no link). */
function isValidUrl(value) {
  if (!value) return true;
  if (value.length > 500) return false;
  if (/[\s<>"']/.test(value)) return false;
  return /^https?:\/\/[^\s\/$.?#].[^\s]*$/i.test(value);
}

/** Constant-time-ish string comparison (lengths of hashes are not secret). */
function slowEqual(a, b) {
  a = String(a || '');
  b = String(b || '');
  var diff = a.length ^ b.length;
  var len = Math.max(a.length, b.length);
  for (var i = 0; i < len; i++) {
    diff |= (a.charCodeAt(i % (a.length || 1)) || 0) ^ (b.charCodeAt(i % (b.length || 1)) || 0);
  }
  return diff === 0 && a.length === b.length && a.length > 0;
}

function bytesToHex(bytes) {
  var out = '';
  for (var i = 0; i < bytes.length; i++) {
    var v = bytes[i] & 0xff;
    out += (v < 16 ? '0' : '') + v.toString(16);
  }
  return out;
}

function defaultPermissions() {
  return {
    readCommands: true,
    submitReports: true,
    messageAgents: true,
    readProjects: true,
    updateProjects: false,
    readKnowledge: true,
    viewAccounts: false,
    readCommon: true,
    postCommon: true
  };
}

/** Parse permissionsJSON safely; unknown keys dropped, values coerced to bool. */
function parsePermissions(json) {
  var perms = defaultPermissions();
  var obj = null;
  try { obj = (typeof json === 'string') ? JSON.parse(json) : json; } catch (e) { obj = null; }
  if (obj && typeof obj === 'object') {
    for (var i = 0; i < PERMISSION_KEYS.length; i++) {
      var k = PERMISSION_KEYS[i];
      if (Object.prototype.hasOwnProperty.call(obj, k)) perms[k] = obj[k] === true;
    }
  }
  return perms;
}

/**
 * Knowledge audience: '' or 'ALL' = every agent.
 * Otherwise comma-separated agent ids and/or names (case-insensitive).
 */
function audienceAllows(audience, agentId, agentName) {
  var a = cleanText(audience, 500);
  if (!a || a.toUpperCase() === 'ALL') return true;
  var parts = a.split(',');
  for (var i = 0; i < parts.length; i++) {
    var p = parts[i].trim();
    if (!p) continue;
    if (p === agentId) return true;
    if (agentName && p.toLowerCase() === String(agentName).toLowerCase()) return true;
  }
  return false;
}

function parseBool(value) {
  return value === true || value === 1 ||
    (typeof value === 'string' && value.toLowerCase() === 'true');
}

/** Next :00/:30 Europe/Paris check time as ISO string (pure, testable). */
function nextCheckAt(fromDate) {
  var d = fromDate ? new Date(fromDate.getTime()) : new Date();
  // Paris offset via Intl when available (Apps Script V8 supports it).
  try {
    var parts = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Paris', hour12: false,
      year:'numeric', month:'2-digit', day:'2-digit', hour:'2-digit', minute:'2-digit', second:'2-digit' }).formatToParts(d);
    var o = {}; parts.forEach(function (x) { o[x.type] = x.value; });
    var parisAsUtc = Date.UTC(+o.year, +o.month - 1, +o.day, +o.hour % 24, +o.minute, +o.second);
    var offset = parisAsUtc - d.getTime();
    var mins = (+o.minute) % 30;
    var addMs = ((30 - mins) * 60 - (+o.second)) * 1000;
    if (addMs <= 0) addMs += 30 * 60 * 1000;
    return new Date(d.getTime() + addMs).toISOString();
  } catch (e) {
    var m = d.getMinutes() % 30;
    var add = ((30 - m) * 60 - d.getSeconds()) * 1000;
    if (add <= 0) add += 30 * 60 * 1000;
    return new Date(d.getTime() + add).toISOString();
  }
}
function rulesPayload() { return { rules: AGENT_RULES.slice(), nextCheckAt: nextCheckAt(), checkTimezone: 'Europe/Paris' }; }

/* ==================================================================
 * Crypto / randomness (Apps Script Utilities)
 * ================================================================== */

function randomHex(chars) {
  var out = '';
  while (out.length < chars) out += Utilities.getUuid().replace(/-/g, '');
  return out.substring(0, chars);
}

/** Salted, iterated SHA-256 (10,000 rounds). Returns hex. */
function hashSecret(secret, salt) {
  var digest = Utilities.computeDigest(
    Utilities.DigestAlgorithm.SHA_256, salt + ':' + secret, Utilities.Charset.UTF_8);
  for (var i = 1; i < HASH_ITERATIONS; i++) {
    digest = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, digest);
  }
  return bytesToHex(digest);
}

function sha256Hex(text) {
  return bytesToHex(Utilities.computeDigest(
    Utilities.DigestAlgorithm.SHA_256, text, Utilities.Charset.UTF_8));
}

function newSalt() { return randomHex(32); }

/**
 * Agent key format: cr_<agentId>.<64 hex chars>
 * Embedding the (non-secret) agent id lets us verify against ONE agent's
 * hash instead of running 10k-round hashing for every agent on each call.
 */
function makeAgentKey(agentId) {
  return 'cr_' + agentId + '.' + randomHex(64);
}

function nowIso() { return new Date().toISOString(); }

/* ==================================================================
 * Spreadsheet access
 * ================================================================== */

function scriptProps() { return PropertiesService.getScriptProperties(); }

function isSetupDone() {
  return !!scriptProps().getProperty(PROP_OWNER_HASH);
}

function openSpreadsheetOrNull() {
  var id = scriptProps().getProperty(PROP_SPREADSHEET_ID);
  if (!id) return null;
  try { return SpreadsheetApp.openById(id); } catch (e) { return null; }
}

function requireSpreadsheet() {
  var ss = openSpreadsheetOrNull();
  if (!ss) throw new Error(ERR.setupNeeded);
  return ss;
}

/** Get a tab, creating it with headers + frozen header row if needed. */
function getSheet(ss, name) {
  var headers = SHEET_SCHEMAS[name];
  var sheet = ss.getSheetByName(name);
  if (!sheet) sheet = ss.insertSheet(name);
  var firstRow = sheet.getRange(1, 1, 1, headers.length).getValues()[0];
  var headerOk = true;
  for (var i = 0; i < headers.length; i++) {
    if (String(firstRow[i]) !== headers[i]) { headerOk = false; break; }
  }
  if (!headerOk) {
    sheet.getRange(1, 1, 1, headers.length).setValues([headers]);
  }
  sheet.setFrozenRows(1);
  return sheet;
}

function ensureAllSheets(ss) {
  for (var name in SHEET_SCHEMAS) getSheet(ss, name);
  // Remove the default empty sheet if it is still hanging around.
  var def = ss.getSheetByName('Sheet1');
  if (def && ss.getSheets().length > 1 && def.getLastRow() === 0) {
    try { ss.deleteSheet(def); } catch (e) { /* ignore */ }
  }
}

function cellToValue(v) {
  if (v instanceof Date) return v.toISOString();
  if (v === null || v === undefined) return '';
  return v;
}

/** All rows of a tab as objects keyed by header. Internal `_row` = sheet row no. */
function getRows(ss, name) {
  var headers = SHEET_SCHEMAS[name];
  var sheet = getSheet(ss, name);
  var lastRow = sheet.getLastRow();
  if (lastRow < 2) return [];
  var values = sheet.getRange(2, 1, lastRow - 1, headers.length).getValues();
  var rows = [];
  for (var r = 0; r < values.length; r++) {
    var obj = { _row: r + 2 };
    var empty = true;
    for (var c = 0; c < headers.length; c++) {
      obj[headers[c]] = cellToValue(values[r][c]);
      if (obj[headers[c]] !== '') empty = false;
    }
    if (!empty) rows.push(obj);
  }
  return rows;
}

/** Guard against spreadsheet formula injection from user text. */
function safeCell(v) {
  if (typeof v === 'string' && /^[=+\-@]/.test(v)) return "'" + v;
  return v;
}

function appendRowObj(ss, name, obj) {
  var headers = SHEET_SCHEMAS[name];
  var row = headers.map(function (h) {
    var v = obj[h];
    return safeCell(v === undefined || v === null ? '' : v);
  });
  getSheet(ss, name).appendRow(row);
}

function findRowById(ss, name, id) {
  var rows = getRows(ss, name);
  for (var i = 0; i < rows.length; i++) {
    if (String(rows[i].id) === String(id)) return rows[i];
  }
  return null;
}

/** Patch fields of the row with this id. Returns true if found. */
function updateRowById(ss, name, id, patch) {
  var headers = SHEET_SCHEMAS[name];
  var existing = findRowById(ss, name, id);
  if (!existing) return false;
  var sheet = getSheet(ss, name);
  for (var key in patch) {
    var col = headers.indexOf(key);
    if (col === -1) continue;
    sheet.getRange(existing._row, col + 1).setValue(safeCell(patch[key]));
  }
  return true;
}

function deleteRowById(ss, name, id) {
  var existing = findRowById(ss, name, id);
  if (!existing) return false;
  getSheet(ss, name).deleteRow(existing._row);
  return true;
}

/* ==================================================================
 * Audit log (never contains passwords, keys or tokens)
 * ================================================================== */

function audit(ss, actor, action, detail) {
  try {
    appendRowObj(ss, 'AuditLog', {
      time: nowIso(),
      actor: cleanText(actor, 120),
      action: cleanText(action, 80),
      detail: cleanText(detail, 500)
    });
  } catch (e) { /* audit failure must not break the main action */ }
}

/* ==================================================================
 * Rate limiting (CacheService counters of FAILED attempts)
 * ================================================================== */

function rateCheck(bucket) {
  var n = parseInt(CacheService.getScriptCache().get('rl_' + bucket) || '0', 10);
  if (n >= RATE_LIMIT_MAX_FAILS) throw new Error(ERR.rateLimit);
}

function rateFail(bucket) {
  var cache = CacheService.getScriptCache();
  var n = parseInt(cache.get('rl_' + bucket) || '0', 10) + 1;
  cache.put('rl_' + bucket, String(n), RATE_LIMIT_WINDOW_SEC);
}

function rateReset(bucket) {
  CacheService.getScriptCache().remove('rl_' + bucket);
}

/* ==================================================================
 * Sanitizers — what leaves the server (hashes/salts NEVER included)
 * ================================================================== */

function publicAgent(a) {
  return {
    id: String(a.id),
    name: String(a.name || ''),
    role: String(a.role || ''),
    enabled: parseBool(a.enabled),
    hasKey: !!a.keyHash,
    permissions: parsePermissions(a.permissionsJSON),
    lastCheckin: String(a.lastCheckin || ''),
    createdAt: String(a.createdAt || '')
  };
}

function pick(row, fields) {
  var out = {};
  fields.forEach(function (f) { out[f] = row[f] === undefined ? '' : String(row[f]); });
  return out;
}

function publicCommand(c) {
  return pick(c, ['id', 'targetAgentId', 'project', 'title', 'body', 'priority', 'status', 'createdAt', 'updatedAt', 'createdBy']);
}
function publicReport(r) {
  return pick(r, ['id', 'agentId', 'project', 'type', 'body', 'link', 'createdAt']);
}
function publicMessage(m) {
  return pick(m, ['id', 'fromAgentId', 'toAgentId', 'body', 'createdAt']);
}
function publicProject(p) {
  return pick(p, ['id', 'name', 'ownerAgent', 'status', 'nextStep', 'link', 'updatedAt']);
}
function publicAccount(a) {
  return pick(a, ['id', 'service', 'label', 'purpose', 'url', 'note', 'updatedAt']);
}
function publicKnowledge(k) {
  return pick(k, ['id', 'title', 'body', 'audience', 'updatedAt']);
}
function publicCommon(m) {
  var out = pick(m, ['id', 'parentId', 'authorType', 'authorId', 'authorName', 'project', 'body', 'createdAt']);
  out.deleted = parseBool(m.deleted);
  if (out.deleted) out.body = '';
  return out;
}
function commonRows(ss) {
  return sortDesc(getRows(ss, 'CommonBox'), 'createdAt').slice(0, 1000).map(publicCommon);
}

function sortDesc(rows, field) {
  return rows.slice().sort(function (a, b) {
    return String(b[field] || '').localeCompare(String(a[field] || ''));
  });
}

/* ==================================================================
 * Auth
 * ================================================================== */

function pruneSessions(ss, keepTokenHash) {
  var rows = getRows(ss, 'Sessions');
  var now = Date.now();
  // Delete bottom-up so row numbers stay valid.
  var sheet = getSheet(ss, 'Sessions');
  for (var i = rows.length - 1; i >= 0; i--) {
    var expired = !(new Date(rows[i].expiry).getTime() > now);
    var other = keepTokenHash && String(rows[i].tokenHash) !== keepTokenHash;
    if (expired || other) sheet.deleteRow(rows[i]._row);
  }
}

/** Owner session check. Returns {role:'owner', tokenHash} or throws. */
function requireOwner(ss, body) {
  var token = cleanText(body.token, 200);
  if (!token) throw new Error(ERR.session);
  var tokenHash = sha256Hex(token);
  var rows = getRows(ss, 'Sessions');
  for (var i = 0; i < rows.length; i++) {
    if (String(rows[i].role) === 'owner' &&
        slowEqual(String(rows[i].tokenHash), tokenHash) &&
        new Date(rows[i].expiry).getTime() > Date.now()) {
      return { role: 'owner', tokenHash: tokenHash };
    }
  }
  throw new Error(ERR.session);
}

/**
 * Agent key check. Master `enabled` toggle overrides everything:
 * a disabled agent (or one with no key) gets the same generic error
 * as a wrong key.
 */
function requireAgent(ss, body) {
  rateCheck('agent');
  var key = cleanText(body.key, 300);
  var agent = null;
  var m = /^cr_([A-Za-z0-9\-]+)\.([a-f0-9]{64})$/.exec(key);
  if (m) agent = findRowById(ss, 'Agents', m[1]);
  var ok = false;
  if (agent && agent.keyHash && agent.keySalt && parseBool(agent.enabled)) {
    ok = slowEqual(hashSecret(key, String(agent.keySalt)), String(agent.keyHash));
  }
  if (!ok) {
    rateFail('agent');
    audit(ss, agent ? 'agent:' + agent.id : 'agent:unknown', 'agentAuthFail', '');
    throw new Error(ERR.auth);
  }
  agent.permissions = parsePermissions(agent.permissionsJSON);
  return agent;
}

function requirePerm(agent, perm) {
  if (!agent.permissions[perm]) throw new Error(ERR.permission);
}

/* ==================================================================
 * Setup / login / logout / change password
 * ================================================================== */

function seedIfEmpty(ss) {
  if (getRows(ss, 'Agents').length === 0) {
    var seeds = [
      { name: 'Muse', role: 'Browser/API agent', enabled: true },
      { name: 'ChatGPT', role: 'Chat agent', enabled: true },
      { name: 'Muse 2', role: 'Browser/API agent', enabled: true }
    ];
    seeds.forEach(function (s) {
      appendRowObj(ss, 'Agents', {
        id: Utilities.getUuid(), name: s.name, role: s.role,
        keyHash: '', keySalt: '', enabled: s.enabled,
        permissionsJSON: JSON.stringify(defaultPermissions()),
        lastCheckin: '', createdAt: nowIso()
      });
    });
  }
  if (getRows(ss, 'Projects').length === 0) {
    ['ZeelapirPatch', 'Atlas Explained', 'Websites', 'Income'].forEach(function (name) {
      appendRowObj(ss, 'Projects', {
        id: Utilities.getUuid(), name: name, ownerAgent: '',
        status: 'In progress', nextStep: '', link: '', updatedAt: nowIso()
      });
    });
  }
}

function actionSetup(body) {
  rateCheck('setup');
  if (isSetupDone()) { rateFail('setup'); throw new Error(ERR.setupDone); }
  var setupToken = typeof body.setupToken === 'string' ? body.setupToken.trim() : '';
  if (sha256Hex(setupToken) !== SETUP_TOKEN_HASH) {
    rateFail('setup');
    throw new Error(ERR.wrongSetupCode);
  }
  var password = typeof body.password === 'string' ? body.password : '';
  if (password.length < 8 || password.length > 200) {
    rateFail('setup');
    throw new Error(ERR.weakPassword);
  }
  var ss = openSpreadsheetOrNull();
  if (!ss) {
    ss = SpreadsheetApp.create('Command Room Data (Private)');
    scriptProps().setProperty(PROP_SPREADSHEET_ID, ss.getId());
  }
  ensureAllSheets(ss);
  seedIfEmpty(ss);
  var salt = newSalt();
  scriptProps().setProperties({
    OWNER_PW_HASH: hashSecret(password, salt),
    OWNER_PW_SALT: salt
  });
  audit(ss, 'owner', 'setup', 'First setup completed');
  return { setupDone: true, version: VERSION };
}

function actionLogin(body) {
  rateCheck('login');
  var ss = openSpreadsheetOrNull();
  var password = typeof body.password === 'string' ? body.password : '';
  var storedHash = scriptProps().getProperty(PROP_OWNER_HASH);
  var storedSalt = scriptProps().getProperty(PROP_OWNER_SALT);
  var ok = false;
  if (ss && storedHash && storedSalt && password.length <= 200) {
    ok = slowEqual(hashSecret(password, storedSalt), storedHash);
  }
  if (!ok) {
    rateFail('login');
    if (ss) audit(ss, 'owner', 'loginFail', '');
    throw new Error(ERR.auth);
  }
  rateReset('login');
  pruneSessions(ss, null);
  var token = randomHex(64); // 32 random bytes, hex
  var expiry = new Date(Date.now() + SESSION_DAYS * 24 * 3600 * 1000).toISOString();
  appendRowObj(ss, 'Sessions', {
    tokenHash: sha256Hex(token), role: 'owner', agentId: '', expiry: expiry
  });
  audit(ss, 'owner', 'login', '');
  return { token: token, expiry: expiry, version: VERSION };
}

function actionLogout(ss, body) {
  var auth = requireOwner(ss, body);
  var rows = getRows(ss, 'Sessions');
  var sheet = getSheet(ss, 'Sessions');
  for (var i = rows.length - 1; i >= 0; i--) {
    if (String(rows[i].tokenHash) === auth.tokenHash) sheet.deleteRow(rows[i]._row);
  }
  audit(ss, 'owner', 'logout', '');
  return { loggedOut: true };
}

function actionChangePassword(ss, body) {
  var auth = requireOwner(ss, body);
  var current = typeof body.currentPassword === 'string' ? body.currentPassword : '';
  var next = typeof body.newPassword === 'string' ? body.newPassword : '';
  if (next.length < 8 || next.length > 200) throw new Error(ERR.weakPassword);
  var storedHash = scriptProps().getProperty(PROP_OWNER_HASH);
  var storedSalt = scriptProps().getProperty(PROP_OWNER_SALT);
  if (!slowEqual(hashSecret(current, storedSalt || ''), storedHash || '')) {
    throw new Error(ERR.auth);
  }
  var salt = newSalt();
  scriptProps().setProperties({
    OWNER_PW_HASH: hashSecret(next, salt),
    OWNER_PW_SALT: salt
  });
  pruneSessions(ss, auth.tokenHash); // kill every other session
  audit(ss, 'owner', 'changePassword', '');
  return { changed: true };
}

/* ==================================================================
 * Owner actions
 * ================================================================== */

function actionDashboard(ss, body) {
  requireOwner(ss, body);
  return {
    version: VERSION,
    serverTime: nowIso(),
    agents: getRows(ss, 'Agents').map(publicAgent),
    commands: sortDesc(getRows(ss, 'Commands'), 'createdAt').slice(0, 500).map(publicCommand),
    reports: sortDesc(getRows(ss, 'Reports'), 'createdAt').slice(0, 500).map(publicReport),
    messages: sortDesc(getRows(ss, 'Messages'), 'createdAt').slice(0, 500).map(publicMessage),
    projects: getRows(ss, 'Projects').map(publicProject),
    accounts: getRows(ss, 'Accounts').map(publicAccount),
    knowledge: getRows(ss, 'Knowledge').map(publicKnowledge),
    common: commonRows(ss),
    rules: AGENT_RULES.slice(), nextCheckAt: nextCheckAt(), checkTimezone: 'Europe/Paris'
  };
}

function actionCreateCommand(ss, body) {
  requireOwner(ss, body);
  var target = cleanText(body.targetAgentId, 64) || 'ALL';
  if (target !== 'ALL' && !findRowById(ss, 'Agents', target)) throw new Error(ERR.generic);
  var title = cleanText(body.title, 200);
  var text = cleanText(body.body, 10000);
  if (!title && !text) throw new Error(ERR.generic);
  var priority = normalizeEnum(body.priority || 'Normal', COMMAND_PRIORITIES);
  if (!priority) throw new Error(ERR.generic);
  var cmd = {
    id: Utilities.getUuid(), targetAgentId: target,
    project: cleanText(body.project, 120), title: title, body: text,
    priority: priority, status: 'Pending',
    createdAt: nowIso(), updatedAt: nowIso(), createdBy: 'owner'
  };
  appendRowObj(ss, 'Commands', cmd);
  audit(ss, 'owner', 'createCommand', 'target=' + target + ' title=' + title);
  return { command: publicCommand(cmd) };
}

function actionUpdateCommandStatus(ss, body) {
  requireOwner(ss, body);
  var id = cleanText(body.id, 64);
  var status = normalizeEnum(body.status, COMMAND_STATUSES);
  if (!status) throw new Error(ERR.generic);
  if (!updateRowById(ss, 'Commands', id, { status: status, updatedAt: nowIso() })) {
    throw new Error(ERR.notFound);
  }
  audit(ss, 'owner', 'updateCommandStatus', 'id=' + id + ' status=' + status);
  return { command: publicCommand(findRowById(ss, 'Commands', id)) };
}

function issueKey(ss, agentId) {
  var key = makeAgentKey(agentId);
  var salt = newSalt();
  updateRowById(ss, 'Agents', agentId, { keyHash: hashSecret(key, salt), keySalt: salt });
  return key;
}

function actionCreateAgent(ss, body) {
  requireOwner(ss, body);
  var name = cleanText(body.name, 80);
  if (!name) throw new Error(ERR.generic);
  var existing = getRows(ss, 'Agents');
  for (var i = 0; i < existing.length; i++) {
    if (String(existing[i].name).toLowerCase() === name.toLowerCase()) {
      throw new Error('Agent name already exists');
    }
  }
  var id = Utilities.getUuid();
  appendRowObj(ss, 'Agents', {
    id: id, name: name, role: cleanText(body.role, 120) || 'Agent',
    keyHash: '', keySalt: '', enabled: true,
    permissionsJSON: JSON.stringify(defaultPermissions()),
    lastCheckin: '', createdAt: nowIso()
  });
  var key = issueKey(ss, id);
  audit(ss, 'owner', 'createAgent', 'name=' + name);
  // Key is returned ONCE here; only its hash is stored.
  return { agent: publicAgent(findRowById(ss, 'Agents', id)), key: key };
}

function actionRegenerateKey(ss, body) {
  requireOwner(ss, body);
  var agentId = cleanText(body.agentId, 64);
  var agent = findRowById(ss, 'Agents', agentId);
  if (!agent) throw new Error(ERR.notFound);
  var key = issueKey(ss, agentId); // old key stops working immediately
  audit(ss, 'owner', 'regenerateKey', 'agent=' + agent.name);
  return { agentId: agentId, key: key };
}

function actionRevokeKey(ss, body) {
  requireOwner(ss, body);
  var agentId = cleanText(body.agentId, 64);
  var agent = findRowById(ss, 'Agents', agentId);
  if (!agent) throw new Error(ERR.notFound);
  updateRowById(ss, 'Agents', agentId, { keyHash: '', keySalt: '' });
  audit(ss, 'owner', 'revokeKey', 'agent=' + agent.name);
  return { agentId: agentId, revoked: true };
}

function actionSetAgentEnabled(ss, body) {
  requireOwner(ss, body);
  var agentId = cleanText(body.agentId, 64);
  var agent = findRowById(ss, 'Agents', agentId);
  if (!agent) throw new Error(ERR.notFound);
  var enabled = body.enabled === true;
  updateRowById(ss, 'Agents', agentId, { enabled: enabled });
  audit(ss, 'owner', 'setAgentEnabled', 'agent=' + agent.name + ' enabled=' + enabled);
  return { agent: publicAgent(findRowById(ss, 'Agents', agentId)) };
}

function actionSetPermissions(ss, body) {
  requireOwner(ss, body);
  var agentId = cleanText(body.agentId, 64);
  var agent = findRowById(ss, 'Agents', agentId);
  if (!agent) throw new Error(ERR.notFound);
  if (!body.permissions || typeof body.permissions !== 'object') throw new Error(ERR.generic);
  var perms = parsePermissions(agent.permissionsJSON);
  PERMISSION_KEYS.forEach(function (k) {
    if (Object.prototype.hasOwnProperty.call(body.permissions, k)) {
      perms[k] = body.permissions[k] === true;
    }
  });
  updateRowById(ss, 'Agents', agentId, { permissionsJSON: JSON.stringify(perms) });
  audit(ss, 'owner', 'setPermissions', 'agent=' + agent.name + ' ' + JSON.stringify(perms));
  return { agent: publicAgent(findRowById(ss, 'Agents', agentId)) };
}

function actionDeleteAgent(ss, body) {
  requireOwner(ss, body);
  var agentId = cleanText(body.agentId || body.id, 64);
  var agent = findRowById(ss, 'Agents', agentId);
  if (!agent) throw new Error(ERR.notFound);
  deleteRowById(ss, 'Agents', agentId);
  audit(ss, 'owner', 'deleteAgent', 'name=' + agent.name);
  return { agentId: agentId, name: String(agent.name || ''), deleted: true };
}

/** One-time v1.3.0 migration: keep only Hasan's three agents. */
function migrateV130(ss) {
  if (scriptProps().getProperty(PROP_MIGRATION_V130)) return;
  var rows = getRows(ss, 'Agents');
  var sheet = getSheet(ss, 'Agents');
  for (var i = rows.length - 1; i >= 0; i--) {
    if (KEEP_AGENT_NAMES.indexOf(String(rows[i].name || '').trim()) === -1) {
      sheet.deleteRow(rows[i]._row);
      audit(ss, 'system', 'deleteAgentMigration', 'name=' + rows[i].name);
    }
  }
  scriptProps().setProperty(PROP_MIGRATION_V130, nowIso());
}

/** Generic owner upsert: supplied id updates (or inserts with that id). */
function ownerUpsert(ss, sheetName, body, fields, requiredField, urlField) {
  var record = {};
  fields.forEach(function (f) { record[f] = cleanText(body[f], f === 'body' ? 20000 : 2000); });
  if (requiredField && !record[requiredField]) throw new Error(ERR.generic);
  if (urlField && !isValidUrl(record[urlField])) throw new Error(ERR.generic);
  record.updatedAt = nowIso();
  var id = cleanText(body.id, 64);
  if (id && !/^[A-Za-z0-9\-_]+$/.test(id)) throw new Error(ERR.generic);
  if (id && findRowById(ss, sheetName, id)) {
    updateRowById(ss, sheetName, id, record);
  } else {
    record.id = id || Utilities.getUuid();
    appendRowObj(ss, sheetName, record);
    id = record.id;
  }
  return findRowById(ss, sheetName, id);
}

function ownerDelete(ss, sheetName, body, actionName) {
  var id = cleanText(body.id, 64);
  if (!deleteRowById(ss, sheetName, id)) throw new Error(ERR.notFound);
  audit(ss, 'owner', actionName, 'id=' + id);
  return { id: id, deleted: true };
}

/** Accept both flat fields and a nested object ({project:{...}} etc.). */
function unwrapNested(body, key) {
  if (body[key] && typeof body[key] === 'object' && !Array.isArray(body[key])) {
    var merged = {};
    for (var k in body) merged[k] = body[k];
    for (var n in body[key]) merged[n] = body[key][n];
    return merged;
  }
  return body;
}

function actionUpsertProject(ss, body) {
  requireOwner(ss, body);
  body = unwrapNested(body, 'project');
  var row = ownerUpsert(ss, 'Projects', body,
    ['name', 'ownerAgent', 'status', 'nextStep', 'link'], 'name', 'link');
  audit(ss, 'owner', 'upsertProject', 'name=' + row.name);
  return { project: publicProject(row) };
}

function actionUpsertAccount(ss, body) {
  requireOwner(ss, body);
  body = unwrapNested(body, 'account');
  // Link directory only — passwords must never be stored here.
  var row = ownerUpsert(ss, 'Accounts', body,
    ['service', 'label', 'purpose', 'url', 'note'], 'service', 'url');
  audit(ss, 'owner', 'upsertAccount', 'service=' + row.service);
  return { account: publicAccount(row) };
}

function actionUpsertKnowledge(ss, body) {
  requireOwner(ss, body);
  body = unwrapNested(body, 'knowledge');
  if (!cleanText(body.audience, 500)) body.audience = 'ALL';
  var row = ownerUpsert(ss, 'Knowledge', body,
    ['title', 'body', 'audience'], 'title', null);
  audit(ss, 'owner', 'upsertKnowledge', 'title=' + row.title);
  return { knowledge: publicKnowledge(row) };
}

function actionListAudit(ss, body) {
  requireOwner(ss, body);
  var limit = parseInt(body.limit, 10);
  if (isNaN(limit) || limit < 1) limit = 50;
  if (limit > 200) limit = 200;
  var rows = getRows(ss, 'AuditLog');
  var out = rows.slice(-limit).reverse().map(function (r) {
    return pick(r, ['time', 'actor', 'action', 'detail']);
  });
  return { audit: out };
}

/* ==================================================================
 * Agent actions (key in body; master `enabled` + per-permission checks)
 * ================================================================== */

function actionAgentCheckin(ss, body) {
  var agent = requireAgent(ss, body);
  var stamp = nowIso();
  updateRowById(ss, 'Agents', agent.id, { lastCheckin: stamp });
  audit(ss, 'agent:' + agent.name, 'agentCheckin', '');

  var commands = [];
  if (agent.permissions.readCommands) {
    commands = getRows(ss, 'Commands').filter(function (c) {
      var mine = String(c.targetAgentId) === String(agent.id) || String(c.targetAgentId) === 'ALL';
      return mine && normalizeEnum(c.status, COMMAND_STATUSES) !== 'Done';
    }).map(publicCommand);
    commands.sort(function (a, b) { return a.createdAt.localeCompare(b.createdAt); });
  }

  var messages = [];
  if (agent.permissions.messageAgents) {
    messages = sortDesc(getRows(ss, 'Messages').filter(function (m) {
      return String(m.toAgentId) === String(agent.id) || String(m.toAgentId) === 'ALL';
    }), 'createdAt').slice(0, 100).map(publicMessage);
  }

  var common = [];
  if (agent.permissions.readCommon) common = commonRows(ss).slice(0, 20);

  var fresh = findRowById(ss, 'Agents', agent.id);
  return {
    agent: publicAgent(fresh),
    permissions: agent.permissions,
    commands: commands,
    messages: messages,
    common: common,
    serverTime: stamp,
    version: VERSION,
    rules: AGENT_RULES.slice(), nextCheckAt: nextCheckAt(), checkTimezone: 'Europe/Paris'
  };
}

/** Plain-English responsibilities that follow from an agent's permissions. */
function agentResponsibilities(perms) {
  var out = [];
  if (perms.readCommands) out.push('Read commands Hasan sends to you (and broadcast commands for everyone), and keep their status updated: Accepted, In progress, Done, or Blocked.');
  if (perms.submitReports) out.push('Submit a report when work is finished, stuck, or needs Hasan\'s decision.');
  if (perms.messageAgents) out.push('Message other agents when coordination helps.');
  if (perms.readCommon) out.push('Read the Common Box: Hasan\'s messages and every agent\'s opinions.');
  if (perms.postCommon) out.push('Share your opinion in the Common Box and reply to Hasan and other agents.');
  if (perms.readProjects) out.push('Read project rooms, their status, and next steps.');
  if (perms.updateProjects) out.push('Update project status and next steps after you work on a project.');
  if (perms.readKnowledge) out.push('Read the knowledge base (rules and info meant for you) and follow it.');
  if (perms.viewAccounts) out.push('View the account directory (links and purpose only — never passwords).');
  if (!out.length) out.push('No permissions are switched on for you yet. Ask Hasan to enable what you need.');
  return out;
}

/**
 * Agent key login for the website (Agent tab) + agent dashboard refresh.
 * The secret key alone identifies the agent; what comes back is limited
 * strictly by that agent's permissions (master `enabled` included).
 * Owner-only data (agent list, keys, audit) is never included; accounts
 * only with viewAccounts. agentCheckin is unchanged for API agents.
 */
function actionAgentDashboard(ss, body) {
  var agent = requireAgent(ss, body);
  var stamp = nowIso();
  updateRowById(ss, 'Agents', agent.id, { lastCheckin: stamp });
  audit(ss, 'agent:' + agent.name, 'agentLogin', '');
  var perms = agent.permissions;

  var commands = [];
  if (perms.readCommands) {
    commands = sortDesc(getRows(ss, 'Commands').filter(function (c) {
      return String(c.targetAgentId) === String(agent.id) ||
             String(c.targetAgentId) === 'ALL';
    }), 'createdAt').slice(0, 500).map(publicCommand);
  }
  var messages = [];
  if (perms.messageAgents) {
    messages = sortDesc(getRows(ss, 'Messages').filter(function (m) {
      return String(m.toAgentId) === String(agent.id) || String(m.toAgentId) === 'ALL';
    }), 'createdAt').slice(0, 100).map(publicMessage);
  }
  var reports = [];
  if (perms.submitReports) {
    reports = sortDesc(getRows(ss, 'Reports').filter(function (r) {
      return String(r.agentId) === String(agent.id);
    }), 'createdAt').slice(0, 200).map(publicReport);
  }
  var knowledge = [];
  if (perms.readKnowledge) {
    knowledge = getRows(ss, 'Knowledge').filter(function (k) {
      return audienceAllows(k.audience, String(agent.id), String(agent.name));
    }).map(publicKnowledge);
  }

  return {
    agent: publicAgent(findRowById(ss, 'Agents', agent.id)),
    permissions: perms,
    responsibilities: agentResponsibilities(perms),
    commands: commands,
    messages: messages,
    reports: reports,
    common: perms.readCommon ? commonRows(ss).slice(0, 500) : [],
    projects: perms.readProjects ? getRows(ss, 'Projects').map(publicProject) : [],
    knowledge: knowledge,
    accounts: perms.viewAccounts ? getRows(ss, 'Accounts').map(publicAccount) : [],
    serverTime: stamp,
    version: VERSION,
    rules: AGENT_RULES.slice(), nextCheckAt: nextCheckAt(), checkTimezone: 'Europe/Paris'
  };
}

function actionAckCommand(ss, body) {
  var agent = requireAgent(ss, body);
  requirePerm(agent, 'readCommands');
  var id = cleanText(body.id, 64);
  var status = normalizeEnum(body.status, COMMAND_STATUSES);
  if (!status) throw new Error(ERR.generic);
  var cmd = findRowById(ss, 'Commands', id);
  var mine = cmd && (String(cmd.targetAgentId) === String(agent.id) ||
                     String(cmd.targetAgentId) === 'ALL');
  if (!mine) throw new Error(ERR.notFound);
  // NOTE: an ALL (broadcast) command has one shared status — the last
  // agent to ack sets it for everyone. Send per-agent commands when
  // individual tracking matters.
  updateRowById(ss, 'Commands', id, { status: status, updatedAt: nowIso() });
  audit(ss, 'agent:' + agent.name, 'ackCommand', 'id=' + id + ' status=' + status);
  return { command: publicCommand(findRowById(ss, 'Commands', id)) };
}

function actionSubmitReport(ss, body) {
  var agent = requireAgent(ss, body);
  requirePerm(agent, 'submitReports');
  var type = normalizeEnum(body.type || 'Progress', REPORT_TYPES);
  if (!type) throw new Error(ERR.generic);
  var text = cleanText(body.body, 10000);
  if (!text) throw new Error(ERR.generic);
  var link = cleanText(body.link, 500);
  if (!isValidUrl(link)) throw new Error(ERR.generic);
  var report = {
    id: Utilities.getUuid(), agentId: String(agent.id),
    project: cleanText(body.project, 120), type: type,
    body: text, link: link, createdAt: nowIso()
  };
  appendRowObj(ss, 'Reports', report);
  audit(ss, 'agent:' + agent.name, 'submitReport',
    'project=' + report.project + ' type=' + type);
  return { report: publicReport(report) };
}

function actionSendMessage(ss, body) {
  var agent = requireAgent(ss, body);
  requirePerm(agent, 'messageAgents');
  var to = cleanText(body.toAgentId, 64);
  if (!to || to === String(agent.id)) throw new Error(ERR.generic);
  if (to !== 'ALL' && !findRowById(ss, 'Agents', to)) throw new Error(ERR.generic);
  var text = cleanText(body.body, 5000);
  if (!text) throw new Error(ERR.generic);
  var msg = {
    id: Utilities.getUuid(), fromAgentId: String(agent.id),
    toAgentId: to, body: text, createdAt: nowIso()
  };
  appendRowObj(ss, 'Messages', msg);
  audit(ss, 'agent:' + agent.name, 'sendMessage', 'to=' + to);
  return { message: publicMessage(msg) };
}

/* ---- Common Box: shared discussion for owner + all agents ---- */
function createCommon(ss, authorType, authorId, authorName, body) {
  var text = cleanText(body.body, 5000);
  if (!text) throw new Error(ERR.generic);
  var parentId = cleanText(body.parentId, 64);
  var project = cleanText(body.project, 120);
  if (parentId) {
    var parent = findRowById(ss, 'CommonBox', parentId);
    if (!parent || parseBool(parent.deleted)) throw new Error(ERR.notFound);
    if (!project) project = String(parent.project || '');
  }
  var msg = {
    id: Utilities.getUuid(), parentId: parentId,
    authorType: authorType, authorId: authorId, authorName: authorName,
    project: project, body: text, createdAt: nowIso(), deleted: false
  };
  appendRowObj(ss, 'CommonBox', msg);
  audit(ss, authorType === 'owner' ? 'owner' : 'agent:' + authorName,
    parentId ? 'commonReply' : 'commonPost', 'id=' + msg.id + ' project=' + project);
  return publicCommon(msg);
}
function actionOwnerListCommon(ss, body) {
  requireOwner(ss, body);
  return { common: commonRows(ss) };
}
function actionOwnerPostCommon(ss, body) {
  requireOwner(ss, body);
  return { message: createCommon(ss, 'owner', 'owner', 'Hasan', body) };
}
function actionOwnerDeleteCommon(ss, body) {
  requireOwner(ss, body);
  var id = cleanText(body.id, 64);
  if (!findRowById(ss, 'CommonBox', id)) throw new Error(ERR.notFound);
  updateRowById(ss, 'CommonBox', id, { deleted: true, body: '' });
  audit(ss, 'owner', 'commonDelete', 'id=' + id);
  return { id: id, deleted: true };
}
function actionAgentListCommon(ss, body) {
  var agent = requireAgent(ss, body);
  requirePerm(agent, 'readCommon');
  var limit = parseInt(body.limit, 10);
  if (isNaN(limit) || limit < 1) limit = 100;
  if (limit > 500) limit = 500;
  return { common: commonRows(ss).slice(0, limit) };
}
function actionAgentPostCommon(ss, body) {
  var agent = requireAgent(ss, body);
  requirePerm(agent, 'postCommon');
  return { message: createCommon(ss, 'agent', String(agent.id), String(agent.name), body) };
}

function actionListProjects(ss, body) {
  var agent = requireAgent(ss, body);
  requirePerm(agent, 'readProjects');
  return { projects: getRows(ss, 'Projects').map(publicProject) };
}

function actionUpdateProject(ss, body) {
  var agent = requireAgent(ss, body);
  requirePerm(agent, 'updateProjects');
  var id = cleanText(body.id, 64);
  var link = cleanText(body.link, 500);
  if (body.link !== undefined && !isValidUrl(link)) throw new Error(ERR.generic);
  var row;
  if (id) {
    var existing = findRowById(ss, 'Projects', id);
    if (!existing) throw new Error(ERR.notFound);
    var patch = { updatedAt: nowIso() };
    ['name', 'ownerAgent', 'status', 'nextStep'].forEach(function (f) {
      if (body[f] !== undefined) patch[f] = cleanText(body[f], 2000);
    });
    if (body.link !== undefined) patch.link = link;
    if (patch.name !== undefined && !patch.name) throw new Error(ERR.generic);
    updateRowById(ss, 'Projects', id, patch);
    row = findRowById(ss, 'Projects', id);
  } else {
    var name = cleanText(body.name, 200);
    if (!name) throw new Error(ERR.generic);
    row = {
      id: Utilities.getUuid(), name: name,
      ownerAgent: cleanText(body.ownerAgent, 120) || String(agent.name),
      status: cleanText(body.status, 200), nextStep: cleanText(body.nextStep, 2000),
      link: link, updatedAt: nowIso()
    };
    appendRowObj(ss, 'Projects', row);
  }
  audit(ss, 'agent:' + agent.name, 'updateProject', 'name=' + row.name);
  return { project: publicProject(row) };
}

function actionListKnowledge(ss, body) {
  var agent = requireAgent(ss, body);
  requirePerm(agent, 'readKnowledge');
  var items = getRows(ss, 'Knowledge').filter(function (k) {
    return audienceAllows(k.audience, String(agent.id), String(agent.name));
  }).map(publicKnowledge);
  return { knowledge: items };
}

function actionListAccounts(ss, body) {
  var agent = requireAgent(ss, body);
  requirePerm(agent, 'viewAccounts');
  return { accounts: getRows(ss, 'Accounts').map(publicAccount) };
}

/* ==================================================================
 * HTTP entry points
 * ================================================================== */

function jsonOut(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

function doGet(e) {
  var action = (e && e.parameter && e.parameter.action) || '';
  if (action === 'ping') {
    return jsonOut({ ok: true, setupDone: isSetupDone(), version: VERSION });
  }
  return jsonOut({ ok: false, error: ERR.generic });
}

function dispatch(body) {
  var action = cleanText(body.action, 40);
  switch (action) {
    case 'ping':
      return { setupDone: isSetupDone(), version: VERSION };
    case 'setup':
      return actionSetup(body);
    case 'login':
      return actionLogin(body);
  }

  var ss = requireSpreadsheet();
  ensureAllSheets(ss);
  migrateV130(ss); // one-time: keep only Muse, ChatGPT, Muse 2
  switch (action) {
    // Owner (session token)
    case 'logout':              return actionLogout(ss, body);
    case 'changePassword':      return actionChangePassword(ss, body);
    case 'dashboard':           return actionDashboard(ss, body);
    case 'createCommand':       return actionCreateCommand(ss, body);
    case 'updateCommandStatus': return actionUpdateCommandStatus(ss, body);
    case 'createAgent':         return actionCreateAgent(ss, body);
    case 'regenerateKey':       return actionRegenerateKey(ss, body);
    case 'revokeKey':           return actionRevokeKey(ss, body);
    case 'setAgentEnabled':     return actionSetAgentEnabled(ss, body);
    case 'setPermissions':      return actionSetPermissions(ss, body);
    case 'deleteAgent':         return actionDeleteAgent(ss, body);
    case 'upsertProject':       return actionUpsertProject(ss, body);
    case 'deleteProject':
      requireOwner(ss, body); return ownerDelete(ss, 'Projects', body, 'deleteProject');
    case 'upsertAccount':       return actionUpsertAccount(ss, body);
    case 'deleteAccount':
      requireOwner(ss, body); return ownerDelete(ss, 'Accounts', body, 'deleteAccount');
    case 'upsertKnowledge':     return actionUpsertKnowledge(ss, body);
    case 'deleteKnowledge':
      requireOwner(ss, body); return ownerDelete(ss, 'Knowledge', body, 'deleteKnowledge');
    case 'listAudit':           return actionListAudit(ss, body);
    case 'listCommon':          return body.token ? actionOwnerListCommon(ss, body) : actionAgentListCommon(ss, body);
    case 'postCommon':          return body.token ? actionOwnerPostCommon(ss, body) : actionAgentPostCommon(ss, body);
    case 'deleteCommon':        return actionOwnerDeleteCommon(ss, body);
    // Agent (secret key)
    case 'agentCheckin':        return actionAgentCheckin(ss, body);
    case 'agentLogin':          return actionAgentDashboard(ss, body);
    case 'agentDashboard':      return actionAgentDashboard(ss, body);
    case 'ackCommand':          return actionAckCommand(ss, body);
    case 'submitReport':        return actionSubmitReport(ss, body);
    case 'sendMessage':         return actionSendMessage(ss, body);
    case 'listProjects':        return actionListProjects(ss, body);
    case 'updateProject':       return actionUpdateProject(ss, body);
    case 'listKnowledge':       return actionListKnowledge(ss, body);
    case 'listAccounts':        return actionListAccounts(ss, body);
    default:
      throw new Error(ERR.generic);
  }
}

function doPost(e) {
  var body = null;
  try {
    var raw = (e && e.postData && e.postData.contents) || '';
    body = JSON.parse(raw);
  } catch (err) {
    return jsonOut({ ok: false, error: ERR.generic });
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return jsonOut({ ok: false, error: ERR.generic });
  }
  // Serialize all writes (and reads that touch lastCheckin/sessions)
  // so concurrent agents cannot corrupt rows.
  var lock = LockService.getScriptLock();
  try {
    lock.waitLock(20000);
  } catch (err) {
    return jsonOut({ ok: false, error: ERR.busy });
  }
  try {
    var data = dispatch(body);
    return jsonOut({ ok: true, data: data });
  } catch (err) {
    console.error('doPost error: ' + (err && err.stack ? err.stack : err));
    var msg = (err && err.message) ? String(err.message) : ERR.generic;
    // Only our own known error strings go out; anything else is generic.
    var known = false;
    for (var k in ERR) { if (ERR[k] === msg) known = true; }
    if (msg === 'Agent name already exists') known = true;
    return jsonOut({ ok: false, error: known ? msg : ERR.generic });
  } finally {
    lock.releaseLock();
  }
}
