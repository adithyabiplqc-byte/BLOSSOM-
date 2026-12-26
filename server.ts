import express from "express";
import path from "path";
import fs from "fs";
import { gzip } from "zlib";
import { promisify } from "util";
import { GoogleGenAI } from "@google/genai";

const gzipAsync = promisify(gzip);
import { INITIAL_DB } from "./src/data/initialDb.ts";
import { ZONES, UNITS, SUPPLIERS, ITEMS, COLORS, SIZES, CUPSIZES, DEFECTS, OPERATIONS, MACHINES, STYLES, LINES } from "./src/constants.ts";

const CONFIG_FILE = path.join(process.cwd(), ".gas_url");
const CONFIG_DRIVE_FILE = path.join(process.cwd(), ".gas_drive_url");
const SPREADSHEET_FILE = path.join(process.cwd(), ".gas_spreadsheet_id");

const USER_SHEET_URL = "https://script.google.com/macros/s/AKfycbyL_MvOPBQF_6MXQqSkbubOnd1v8N040U90JhXtvAvw5crN-GVQCzNHWAMfIOjBihzPug/exec";
const USER_DRIVE_URL = "https://script.google.com/macros/s/AKfycbyKWMLBVEs8L_5K-j4COuyNUGxngjs0NlG2Um3RuXwZZmIM5-lAof3sEfONj581y-lJ/exec";

const HARDCODED_GAS_URLS = [USER_SHEET_URL];
const HARDCODED_GAS_URL = USER_SHEET_URL;
const HARDCODED_DRIVE_URL = USER_DRIVE_URL;

// Auto-initialize connection configuration files on container boot so every device works out of the box
try {
  if (!fs.existsSync(CONFIG_FILE) || fs.readFileSync(CONFIG_FILE, 'utf8').includes("AKfycbzyJE21jeRLP") || fs.readFileSync(CONFIG_FILE, 'utf8').includes("AKfycbxd") || fs.readFileSync(CONFIG_FILE, 'utf8').includes("AKfycbwK") || fs.readFileSync(CONFIG_FILE, 'utf8').includes("AKfycbzr") || fs.readFileSync(CONFIG_FILE, 'utf8').includes("AKfycbzk") || fs.readFileSync(CONFIG_FILE, 'utf8').includes("AKfycbwovJafP") || fs.readFileSync(CONFIG_FILE, 'utf8').includes("AKfycbwD3") || fs.readFileSync(CONFIG_FILE, 'utf8').includes("AKfycbzbw") || fs.readFileSync(CONFIG_FILE, 'utf8').includes("AKfycbzHWM") || fs.readFileSync(CONFIG_FILE, 'utf8').includes("AKfycbwYSCpiux23UQp0I66XtYLC0STD494rcPN7FmOe6JsW4qym_gLbdNkpqvizbGKSfVqs")) {
    fs.writeFileSync(CONFIG_FILE, USER_SHEET_URL);
    console.log("[BOOT CONFIG] Auto-initialized permanent Google Sheets URL:", USER_SHEET_URL);
  }
  if (!fs.existsSync(CONFIG_DRIVE_FILE) || fs.readFileSync(CONFIG_DRIVE_FILE, 'utf8').includes("AKfycbwK") || fs.readFileSync(CONFIG_DRIVE_FILE, 'utf8').includes("AKfycbzr")) {
    fs.writeFileSync(CONFIG_DRIVE_FILE, USER_DRIVE_URL);
    console.log("[BOOT CONFIG] Auto-initialized permanent Google Drive URL:", USER_DRIVE_URL);
  }
  if (!fs.existsSync(SPREADSHEET_FILE) || fs.readFileSync(SPREADSHEET_FILE, 'utf8').trim() === "") {
    fs.writeFileSync(SPREADSHEET_FILE, "BOUND_TO_SCRIPT");
    console.log("[BOOT CONFIG] Auto-initialized spreadsheet ID to BOUND_TO_SCRIPT");
  }
} catch (e) {
  console.warn("Could not auto-initialize .gas files:", e);
}

// Global process error handlers to ensure high availability and prevent container crashes
process.on("unhandledRejection", (reason, promise) => {
  console.warn("[SYSTEM SAFEGUARD] Unhandled Rejection at:", promise, "reason:", reason);
});

process.on("uncaughtException", (error) => {
  console.error("[SYSTEM SAFEGUARD] Uncaught Exception caught:", error);
});

let FIREBASE_API_KEY = "";
let FIREBASE_PROJECT_ID = "gen-lang-client-0333084315";

try {
  const firebaseConfigPath = path.join(process.cwd(), "firebase-applet-config.json");
  if (fs.existsSync(firebaseConfigPath)) {
    const config = JSON.parse(fs.readFileSync(firebaseConfigPath, 'utf8'));
    if (config.apiKey) FIREBASE_API_KEY = config.apiKey;
    if (config.projectId) FIREBASE_PROJECT_ID = config.projectId;
  }
} catch (e) {
  console.warn("Failed to load firebase-applet-config.json on startup:", e);
}

let cachedFsConfig: any = null;
let lastFsFetchTime = 0;
const CACHE_TTL = 3 * 60 * 1000; // Cache Firestore config for 3 minutes

let isFirestoreAvailable: boolean = true;
let isFirestoreChecked: boolean = false;

function handleFirestoreError(resStatus: number, resText: string): boolean {
  if (
    resStatus === 404 ||
    resStatus === 401 ||
    resStatus === 403 ||
    resText.includes("does not exist") ||
    resText.includes("NOT_FOUND") ||
    resText.includes("API keys are not supported")
  ) {
    if (isFirestoreAvailable) {
      isFirestoreAvailable = false;
      console.log(`[FIRESTORE] Cloud Firestore database is not provisioned on project (${FIREBASE_PROJECT_ID}). BQOS is operating smoothly in primary Google Sheets & local persistent DB mode.`);
    }
    return true;
  }
  return false;
}

async function checkFirestoreAvailability(): Promise<boolean> {
  if (isFirestoreChecked) return isFirestoreAvailable;
  isFirestoreChecked = true;
  if (!FIREBASE_API_KEY || !FIREBASE_PROJECT_ID) {
    isFirestoreAvailable = false;
    return false;
  }
  try {
    const keyParam = `?key=${FIREBASE_API_KEY}`;
    const url = `https://firestore.googleapis.com/v1/projects/${FIREBASE_PROJECT_ID}/databases/(default)/documents/system_config/ping${keyParam}`;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 2000);
    const res = await fetch(url, { signal: controller.signal as any });
    clearTimeout(timeout);
    if (!res.ok) {
      const text = await res.text();
      handleFirestoreError(res.status, text);
    } else {
      isFirestoreAvailable = true;
    }
  } catch (e) {
    isFirestoreAvailable = false;
  }
  return isFirestoreAvailable;
}

// High-performance response cache + SWR + in-flight coalescing for read queries
const apiReadCache = new Map<string, { timestamp: number; data: any }>();
const inFlightGasReads = new Map<string, Promise<any>>();
const READ_CACHE_TTL = 45000; // 45s fresh TTL, invalidated immediately on any write or forceRefresh
const SLOW_META_CACHE_TTL = 120000; // 120s fresh TTL for zone mappings & settings
const MATERIAL_CACHE_TTL = 5 * 60 * 1000; // 5m fresh TTL for 10k+ Material dataset (background synced + instant write invalidation)
const SWR_MAX_AGE = 15 * 60 * 1000; // 15 minutes stale-while-revalidate window
const lastSyncByAction = new Map<string, number>();

function getCanonicalSyncAction(action: string): string {
  if (action === 'api_get8ROUNDSYSTEMData') return 'api_getInlineData';
  if (action === 'api_getZoneMapping') return 'api_getZoneMappings';
  return action;
}

function getCacheTtlForAction(action: string): number {
  if (action === 'api_getMaterialData') {
    return MATERIAL_CACHE_TTL;
  }
  if (
    action === 'api_getZoneMappings' ||
    action === 'api_getZoneMapping' ||
    action === 'api_getUserSettings' ||
    action === 'api_getGlobalSettings'
  ) {
    return SLOW_META_CACHE_TTL;
  }
  return READ_CACHE_TTL;
}

function clearApiReadCache() {
  apiReadCache.clear();
  lastSyncByAction.clear();
}

function compactSettingsObject(raw: any, dropSuppliersAlias: boolean = false): any {
  if (!raw || typeof raw !== 'object') return raw;
  const s = { ...raw };
  if ((!Array.isArray(s.ITEMS) || s.ITEMS.length === 0)) {
    const altItems = s.ITEM || s['ITEM NAME'] || s.ITEM_NAME;
    if (Array.isArray(altItems) && altItems.length > 0) {
      s.ITEMS = altItems;
    }
  }
  delete s.ITEM;
  delete s['ITEM NAME'];
  delete s.ITEM_NAME;

  if ((!Array.isArray(s.SUPPLIER) || s.SUPPLIER.length === 0)) {
    const altSup = s.SUPPLIERS || s['SUPPLIER NAME'] || s.SUPPLIER_NAME;
    if (Array.isArray(altSup) && altSup.length > 0) {
      s.SUPPLIER = altSup;
    }
  }
  delete s['SUPPLIER NAME'];
  delete s.SUPPLIER_NAME;
  if (dropSuppliersAlias && Array.isArray(s.SUPPLIER)) {
    delete s.SUPPLIERS;
  }
  return s;
}

function compactOutgoingPayload(action: string, data: any): any {
  if (!data || typeof data !== 'object') return data;
  if (action === 'api_getInitialData' && data.settings && typeof data.settings === 'object') {
    return {
      ...data,
      settings: compactSettingsObject(data.settings, true)
    };
  }
  if (action === 'api_getUserSettings' || action === 'api_getGlobalSettings') {
    if (data.settings && typeof data.settings === 'object') {
      return { ...data, settings: compactSettingsObject(data.settings, true) };
    }
    return compactSettingsObject(data, true);
  }
  return data;
}

const ZONED_ALL_NORMALIZED_ACTIONS = new Set([
  'api_getWorkorders',
  'api_getUsers',
  'api_getZoneMappings',
  'api_getZoneMapping',
  'api_getMaterialData',
  'api_getCuttingData',
  'api_getInlineData',
  'api_getEndlineData',
  'api_getAQLData',
  'api_getFinalAuditData',
  'api_get8ROUNDSYSTEMData',
  'api_getCustomerComplaints',
  'api_getREPORTS_SOPData'
]);

function buildNormalizedReadCacheKey(action: string, params: any[], spreadsheetId: string = ''): string {
  const sanitized = Array.isArray(params)
    ? params.map((p: any) => {
        if (p && typeof p === 'object' && !Array.isArray(p) && 'forceRefresh' in p) {
          const { forceRefresh, ...rest } = p;
          return rest;
        }
        return p;
      })
    : [];

  if (action === 'api_getInitialData') {
    const p0 = sanitized[0];
    const zone = String((typeof p0 === 'string' ? p0 : p0?.zone) || 'ALL').trim().toUpperCase() || 'ALL';
    const userCode = String((typeof p0 === 'object' && p0?.userCode) ? p0.userCode : '').trim().toUpperCase();
    return `${action}_Z:${zone}_U:${userCode}_${spreadsheetId}`;
  }

  if (ZONED_ALL_NORMALIZED_ACTIONS.has(action)) {
    const p0 = sanitized[0];
    const rawZone = typeof p0 === 'string' ? p0 : (p0 && typeof p0 === 'object' ? (p0.zone || p0.location || '') : '');
    const rawItem = (p0 && typeof p0 === 'object' && p0.item) ? String(p0.item).trim().toUpperCase() : '';
    const normZone = String(rawZone || 'ALL').trim().toUpperCase() || 'ALL';
    const isAllZone = !normZone || normZone === 'ALL' || normZone === 'COMMON' || normZone === 'SYSTEM' || normZone === 'WORKORDER' || normZone === 'SELECT...';
    const isAllItem = !rawItem || rawItem === 'ALL';
    if (sanitized.length <= 1 && isAllZone && isAllItem) {
      return `${action}_ALL_${spreadsheetId}`;
    }
    if (sanitized.length === 1 && isAllItem && !isAllZone) {
      return `${action}_Z:${normZone}_${spreadsheetId}`;
    }
  }

  return `${action}_${JSON.stringify(sanitized)}_${spreadsheetId}`;
}

// Circuit Breaker & Fast-Fail URL Health Tracker
interface UrlHealth {
  isHealthy: boolean;
  lastChecked: number;
  failCount: number;
  lastError?: string;
}
const urlHealthMap = new Map<string, UrlHealth>();

function isUrlHealthy(url: string): boolean {
  if (!url) return false;
  // USER_SHEET_URL and USER_DRIVE_URL are permanent primary production endpoints - always attempt them!
  if (url === USER_SHEET_URL || url === USER_DRIVE_URL) return true;
  const health = urlHealthMap.get(url);
  if (!health) return true; // Optimistic on first attempt
  if (health.isHealthy) return true;
  // If marked unhealthy, allow re-probe after 15 seconds
  const now = Date.now();
  if (now - health.lastChecked > 15000) {
    return true; // Allow probe request
  }
  return false;
}

function markUrlHealth(url: string, ok: boolean, errorMsg?: string) {
  if (!url) return;
  const existing = urlHealthMap.get(url) || { isHealthy: true, lastChecked: 0, failCount: 0 };
  if (ok) {
    existing.isHealthy = true;
    existing.failCount = 0;
    existing.lastChecked = Date.now();
    existing.lastError = undefined;
  } else {
    // Only mark completely unhealthy if it had 5+ consecutive genuine hard failures
    existing.failCount += 1;
    existing.lastChecked = Date.now();
    existing.lastError = errorMsg;
    if (existing.failCount >= 5 && url !== USER_SHEET_URL && url !== USER_DRIVE_URL) {
      existing.isHealthy = false;
    }
  }
  urlHealthMap.set(url, existing);
}

function mergeServerRecords(existing: any[] = [], incoming: any[] = []) {
  const map = new Map<string, any>();
  (existing || []).forEach((r: any) => {
    if (!r) return;
    const key = String(r.id || `${r.billNo || ''}_${r.grn || ''}_${r.itemName || ''}_${r.workorderNumber || r.wo || ''}_${r.checkingDate || r.date || ''}_${r.timestamp || ''}_${r.round || ''}_${r.bundleNo || ''}_${r.worker || ''}`);
    map.set(key, r);
  });
  (incoming || []).forEach((r: any) => {
    if (!r) return;
    const key = String(r.id || `${r.billNo || ''}_${r.grn || ''}_${r.itemName || ''}_${r.workorderNumber || r.wo || ''}_${r.checkingDate || r.date || ''}_${r.timestamp || ''}_${r.round || ''}_${r.bundleNo || ''}_${r.worker || ''}`);
    map.set(key, { ...(map.get(key) || {}), ...r });
  });
  return Array.from(map.values());
}

function resolveActiveSheetUrl(): string {
  let url = USER_SHEET_URL;
  try {
    if (fs.existsSync(CONFIG_FILE)) {
      const fileUrl = fs.readFileSync(CONFIG_FILE, 'utf8').trim();
      if (fileUrl && fileUrl.startsWith("https://script.google.com/macros/s/")) {
        url = fileUrl;
      }
    }
  } catch (e) {}
  return url;
}

function resolveDefaultSpreadsheetId(): string {
  try {
    if (fs.existsSync(SPREADSHEET_FILE)) {
      const s = fs.readFileSync(SPREADSHEET_FILE, 'utf8').trim();
      if (s) return s;
    }
  } catch (e) {}
  return process.env.VITE_SPREADSHEET_ID || "BOUND_TO_SCRIPT";
}

// Fast parallel per-zone Material sync: avoids single 75-240s combined GAS timeout
// and updates each zone progressively in memory & cache without ever dropping other zones.
let activeMaterialZoneSyncPromise: Promise<any[]> | null = null;

function getZonesForMaterialSync(db: any): string[] {
  const zones = new Set<string>(['KERALA', 'TIRUPUR', 'BANGALORE']);
  if (Array.isArray(db?.zone)) {
    db.zone.forEach((z: any) => {
      const zName = String(z?.zone || '').trim().toUpperCase();
      if (zName && zName !== 'ALL' && zName !== 'COMMON' && zName !== 'SYSTEM' && !zName.startsWith('ZMAP-')) {
        zones.add(zName);
      }
    });
  }
  return Array.from(zones);
}

function mergeSingleZoneMaterialRows(existingAll: any[] = [], zoneName: string, remoteZoneRows: any[] = [], db?: any): any[] {
  const cleanZone = (s: string) => String(s || '').trim().toUpperCase().replace(/^(ZONE|UNIT|MODULE|ZMAP)[-\s]*/i, '').replace(/[^A-Z0-9]/g, '');
  const targetClean = cleanZone(zoneName);
  const existingForZone = existingAll.filter((r: any) => cleanZone(r?.zone || r?.location || '') === targetClean);
  const otherZones = existingAll.filter((r: any) => cleanZone(r?.zone || r?.location || '') !== targetClean);

  const normalizedRemote = remoteZoneRows
    .filter((r: any) => r && typeof r === 'object')
    .map((r: any) => {
      if (!r.zone && !r.location) {
        return { ...r, zone: zoneName, location: zoneName };
      }
      return r;
    });

  // Never wipe a populated zone if remote returns empty or unexpectedly truncated (<50%)
  if (normalizedRemote.length === 0 && existingForZone.length > 0) {
    return existingAll;
  }
  const reconciledZone = (existingForZone.length > 100 && normalizedRemote.length < existingForZone.length * 0.5)
    ? mergeServerRecords(existingForZone, normalizedRemote)
    : reconcileRemoteWithLocal('material_reports', existingForZone, normalizedRemote, db);

  return [...otherZones, ...reconciledZone];
}

async function fetchMaterialReportsByZoneParallel(
  url: string,
  spreadsheetId: string,
  targetZonesOverride?: string[],
  timeoutPerZoneMs: number = 120000
): Promise<any[] | null> {
  const isFullSync = !targetZonesOverride || targetZonesOverride.length === 0;
  if (isFullSync && activeMaterialZoneSyncPromise) {
    return activeMaterialZoneSyncPromise;
  }

  const run = (async () => {
    const startDb = readLocalDb();
    const zonesToFetch = (targetZonesOverride && targetZonesOverride.length > 0)
      ? Array.from(new Set(targetZonesOverride.map(z => String(z || '').trim().toUpperCase()).filter(Boolean)))
      : getZonesForMaterialSync(startDb);

    let anyUpdated = false;
    const fetchOneZone = async (zone: string) => {
      const sheetName = `MATERIAL - ${zone}`;
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), timeoutPerZoneMs);
      try {
        const res = await fetch(url, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "api_getDataBySheet", params: [sheetName], spreadsheetId }),
          redirect: 'follow',
          signal: controller.signal as any
        });
        clearTimeout(timeoutId);
        if (!res.ok) return false;
        const text = await res.text();
        if (!text || text.trim().startsWith("<") || text.includes("Page not found")) return false;
        const parsed = JSON.parse(text);
        if (!Array.isArray(parsed) || parsed.length === 0) return false;

        const latestDb = readLocalDb();
        latestDb.material_reports = mergeSingleZoneMaterialRows(latestDb.material_reports || [], zone, parsed, latestDb);
        const nowTs = Date.now();
        apiReadCache.set(buildNormalizedReadCacheKey('api_getMaterialData', [], spreadsheetId), {
          timestamp: nowTs,
          data: latestDb.material_reports
        });
        apiReadCache.set(buildNormalizedReadCacheKey('api_getMaterialData', [{ zone }], spreadsheetId), {
          timestamp: nowTs,
          data: latestDb.material_reports.filter((r: any) =>
            String(r?.zone || r?.location || '').trim().toUpperCase().includes(zone)
          )
        });
        if (isFullSync) {
          lastSyncByAction.set('api_getMaterialData', nowTs);
        }
        writeLocalDb(latestDb, false);
        anyUpdated = true;
        console.log(`[SYNC MATERIAL] ${sheetName}: synced ${parsed.length} live rows (total=${latestDb.material_reports.length})`);
        return true;
      } catch (err: any) {
        clearTimeout(timeoutId);
        console.warn(`[SYNC MATERIAL] ${sheetName} timeout/error:`, err?.message || err);
        return false;
      }
    };

    await Promise.allSettled(zonesToFetch.map(fetchOneZone));

    const finalDb = readLocalDb();
    if (anyUpdated) {
      return finalDb.material_reports || [];
    }
    return null;
  })();

  if (isFullSync) {
    activeMaterialZoneSyncPromise = run as Promise<any[]>;
    run.finally(() => {
      if (activeMaterialZoneSyncPromise === run) {
        activeMaterialZoneSyncPromise = null;
      }
    });
  }
  return run;
}

// Background sync from Google Sheets into local mirror + warm API read cache (batched in parallel + isolated heavy wave)
let activeSyncPromise: Promise<void> | null = null;
async function syncGoogleSheetsData(quiet: boolean = false) {
  if (activeSyncPromise) return activeSyncPromise;
  activeSyncPromise = (async () => {
    try {
      const url = resolveActiveSheetUrl();
      const spreadsheetId = resolveDefaultSpreadsheetId();
      if (!quiet) console.log("[SYNC] Performing live parallel data sync from Google Sheets via", url);

      async function callSheet(action: string, params: any[] = [{ zone: "ALL" }], timeoutMs: number = 45000) {
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
        try {
          const res = await fetch(url, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ action, params }),
            redirect: 'follow',
            signal: controller.signal as any
          });
          clearTimeout(timeoutId);
          if (!res.ok) return null;
          const text = await res.text();
          if (text.trim().startsWith("<") || text.includes("Page not found")) return null;
          return JSON.parse(text);
        } catch (err) {
          clearTimeout(timeoutId);
          return null;
        }
      }

      const db = readLocalDb();

      // Wave 1: Fast critical startup payloads in parallel
      const [initData, zones, wos, cut, inline] = await Promise.all([
        callSheet("api_getInitialData", [{ zone: "ALL" }], 45000),
        callSheet("api_getZoneMappings", [], 45000),
        callSheet("api_getWorkorders", [{ zone: "ALL" }], 45000),
        callSheet("api_getCuttingData", [], 45000),
        callSheet("api_getInlineData", [], 45000)
      ]);

      if (initData) {
        if (Array.isArray(initData.users) && initData.users.length > 0) {
          db.users = mergePendingServerUserWrites(initData.users);
          initData.users = db.users;
          apiReadCache.set(buildNormalizedReadCacheKey('api_getUsers', [], spreadsheetId), {
            timestamp: Date.now(),
            data: db.users
          });
          lastSyncByAction.set('api_getUsers', Date.now());
        }
        if (Array.isArray(initData.workorders)) {
          db.workorders = reconcileRemoteWithLocal('workorders', db.workorders, initData.workorders, db);
        }
        if (initData.settings && !initData.settings.__isUserSettings) {
          const compacted = compactSettingsObject(initData.settings, false);
          db.settings = db.settings || {};
          db.settings["GLOBAL"] = compacted;
          db.settings["SETTINGS"] = compacted;
        }
        if (Array.isArray(initData.zone) && initData.zone.length > 0) {
          db.zone = initData.zone;
        }
        const compactedInit = compactOutgoingPayload('api_getInitialData', initData);
        apiReadCache.set(buildNormalizedReadCacheKey('api_getInitialData', [{ zone: "ALL" }], spreadsheetId), {
          timestamp: Date.now(),
          data: compactedInit
        });
        lastSyncByAction.set('api_getInitialData', Date.now());
      }

      if (Array.isArray(zones)) {
        db.zone = zones;
        apiReadCache.set(buildNormalizedReadCacheKey('api_getZoneMappings', [], spreadsheetId), {
          timestamp: Date.now(),
          data: zones
        });
        lastSyncByAction.set('api_getZoneMappings', Date.now());
      }

      if (Array.isArray(wos)) {
        db.workorders = reconcileRemoteWithLocal('workorders', db.workorders, wos, db);
        apiReadCache.set(buildNormalizedReadCacheKey('api_getWorkorders', [{ zone: "ALL" }], spreadsheetId), {
          timestamp: Date.now(),
          data: db.workorders
        });
        lastSyncByAction.set('api_getWorkorders', Date.now());
      }
      if (Array.isArray(cut)) {
        db.cutting_reports = reconcileRemoteWithLocal('cutting_reports', db.cutting_reports, cut, db);
        apiReadCache.set(buildNormalizedReadCacheKey('api_getCuttingData', [{ zone: "ALL", item: "ALL" }], spreadsheetId), {
          timestamp: Date.now(),
          data: db.cutting_reports
        });
        lastSyncByAction.set('api_getCuttingData', Date.now());
      }
      if (Array.isArray(inline)) {
        db.sewing_reports = reconcileRemoteWithLocal('sewing_reports', db.sewing_reports, inline, db);
        apiReadCache.set(buildNormalizedReadCacheKey('api_getInlineData', [{ zone: "ALL", item: "ALL" }], spreadsheetId), {
          timestamp: Date.now(),
          data: db.sewing_reports
        });
        lastSyncByAction.set('api_getInlineData', Date.now());
      }

      // Wave 2: Secondary modules in parallel
      const [endline, aql, finalAudit, sop, logs, complaints] = await Promise.all([
        callSheet("api_getEndlineData", [], 45000),
        callSheet("api_getAQLData", [], 45000),
        callSheet("api_getFinalAuditData", [], 45000),
        callSheet("api_getREPORTS_SOPData", [], 45000),
        callSheet("api_getAdminLogs", [], 60000),
        callSheet("api_getCustomerComplaints", [], 45000)
      ]);

      if (Array.isArray(endline)) {
        db.endline_reports = reconcileRemoteWithLocal('endline_reports', db.endline_reports, endline, db);
        lastSyncByAction.set('api_getEndlineData', Date.now());
      }
      if (Array.isArray(aql)) {
        db.aql_reports = reconcileRemoteWithLocal('aql_reports', db.aql_reports, aql, db);
        lastSyncByAction.set('api_getAQLData', Date.now());
      }
      if (Array.isArray(finalAudit)) {
        db.final_reports = reconcileRemoteWithLocal('final_reports', db.final_reports, finalAudit, db);
        apiReadCache.set(buildNormalizedReadCacheKey('api_getFinalAuditData', [{ zone: "ALL", item: "ALL" }], spreadsheetId), {
          timestamp: Date.now(),
          data: db.final_reports
        });
        lastSyncByAction.set('api_getFinalAuditData', Date.now());
      }
      if (Array.isArray(sop)) {
        db.reports_sop = reconcileRemoteWithLocal('reports_sop', db.reports_sop, sop, db);
        lastSyncByAction.set('api_getREPORTS_SOPData', Date.now());
      }
      if (Array.isArray(logs)) {
        db.admin_logs = logs;
        apiReadCache.set(buildNormalizedReadCacheKey('api_getAdminLogs', [], spreadsheetId), {
          timestamp: Date.now(),
          data: logs
        });
        lastSyncByAction.set('api_getAdminLogs', Date.now());
      }
      if (Array.isArray(complaints)) {
        db.customer_complaints = reconcileRemoteWithLocal('customer_complaints', db.customer_complaints, complaints, db);
        apiReadCache.set(buildNormalizedReadCacheKey('api_getCustomerComplaints', [{ zone: "ALL", item: "ALL" }], spreadsheetId), {
          timestamp: Date.now(),
          data: db.customer_complaints
        });
        lastSyncByAction.set('api_getCustomerComplaints', Date.now());
      }

      writeLocalDb(db, false);
      if (Array.isArray(db.endline_reports)) {
        apiReadCache.set(buildNormalizedReadCacheKey('api_getEndlineData', [{ zone: "ALL", item: "ALL" }], spreadsheetId), {
          timestamp: Date.now(),
          data: db.endline_reports
        });
      }
      if (Array.isArray(db.aql_reports)) {
        apiReadCache.set(buildNormalizedReadCacheKey('api_getAQLData', [{ zone: "ALL", item: "ALL" }], spreadsheetId), {
          timestamp: Date.now(),
          data: db.aql_reports
        });
      }

      // Wave 3: Heavy Material Inspection dataset fetched IN PARALLEL per zone tab so
      // Tirupur (~7s) & Kerala (~8s) update immediately and Bangalore (~57s) never causes a full timeout!
      await fetchMaterialReportsByZoneParallel(url, spreadsheetId, undefined, 120000);

      if (!quiet) {
        const finalDb = readLocalDb();
        console.log(`[SYNC] Live Google Sheets parallel sync complete! Users: ${finalDb.users?.length || 0}, Workorders: ${finalDb.workorders?.length || 0}, Material: ${finalDb.material_reports?.length || 0}, Cutting: ${finalDb.cutting_reports?.length || 0}, Zones: ${finalDb.zone?.length || 0}`);
      }
    } catch (syncErr: any) {
      console.warn("[SYNC] Live Google Sheets sync notice:", syncErr.message);
    } finally {
      activeSyncPromise = null;
    }
  })();
  return activeSyncPromise;
}

// Background sync every 5 minutes (boot prewarm runs immediately inside startServer)
setInterval(() => syncGoogleSheetsData(true), 5 * 60 * 1000);

async function getFirestoreConfig() {
  const now = Date.now();
  if (cachedFsConfig && (now - lastFsFetchTime < CACHE_TTL)) {
    return cachedFsConfig;
  }

  // Fast-path: Check local initialized files synchronously so HTTP requests start in 0ms
  try {
    let localGasUrl = "";
    let localSpreadsheetId = "";
    let localGasDriveUrl = "";
    if (fs.existsSync(CONFIG_FILE)) localGasUrl = fs.readFileSync(CONFIG_FILE, 'utf8').trim();
    if (fs.existsSync(SPREADSHEET_FILE)) localSpreadsheetId = fs.readFileSync(SPREADSHEET_FILE, 'utf8').trim();
    if (fs.existsSync(CONFIG_DRIVE_FILE)) localGasDriveUrl = fs.readFileSync(CONFIG_DRIVE_FILE, 'utf8').trim();

    if (localGasUrl && !localGasUrl.includes("AKfycbwK") && !localGasUrl.includes("AKfycbzr") && !localGasUrl.includes("AKfycbwovJafP") && !localGasUrl.includes("AKfycbwD3") && !localGasUrl.includes("AKfycbzbw") && !localGasUrl.includes("AKfycbzHWM")) {
      cachedFsConfig = { gasUrl: localGasUrl, spreadsheetId: localSpreadsheetId || "BOUND_TO_SCRIPT", gasDriveUrl: localGasDriveUrl };
    }
  } catch (e) {}

  if (!isFirestoreAvailable || !FIREBASE_API_KEY || !FIREBASE_PROJECT_ID) {
    return cachedFsConfig;
  }

  // Asynchronously trigger Firestore fetch in background without holding up request
  (async () => {
    try {
      const queryParam = FIREBASE_API_KEY ? `?key=${FIREBASE_API_KEY}` : "";
      const url = `https://firestore.googleapis.com/v1/projects/${FIREBASE_PROJECT_ID}/databases/(default)/documents/system_config/global${queryParam}`;
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 1500);
      const res = await fetch(url, { signal: controller.signal as any });
      clearTimeout(timeout);
      if (res.ok) {
        const data: any = await res.json();
        const fields = data.fields || {};
        const gasUrl = fields.gasUrl?.stringValue || "";
        const spreadsheetId = fields.spreadsheetId?.stringValue || "";
        const gasDriveUrl = fields.gasDriveUrl?.stringValue || "";
        if (gasUrl) {
          cachedFsConfig = { gasUrl, spreadsheetId, gasDriveUrl };
          lastFsFetchTime = Date.now();
        }
      } else {
        const text = await res.text();
        handleFirestoreError(res.status, text);
      }
    } catch (e) {}
  })();

  return cachedFsConfig;
}

async function saveFirestoreConfig(gasUrl: string, spreadsheetId: string, gasDriveUrl = "", forceClear = false) {
  if (!isFirestoreAvailable || !FIREBASE_API_KEY || !FIREBASE_PROJECT_ID) {
    return;
  }
  try {
    let currentGasUrl = gasUrl;
    let currentSpreadsheetId = spreadsheetId;
    let currentGasDriveUrl = gasDriveUrl;
    
    // Fetch and merge current config to make sure we don't clear existing valid coordinates
    if (!forceClear && (!currentGasUrl || !currentSpreadsheetId || !currentGasDriveUrl)) {
      const active = await getFirestoreConfig();
      if (active) {
        if (!currentGasUrl) currentGasUrl = active.gasUrl;
        if (!currentSpreadsheetId) currentSpreadsheetId = active.spreadsheetId;
        if (!currentGasDriveUrl) currentGasDriveUrl = active.gasDriveUrl || "";
      }
    }

    const fields: any = {};
    const fieldPaths: string[] = ["updatedAt"];
    fields.updatedAt = { stringValue: new Date().toISOString() };

    if (currentGasUrl || forceClear) {
      fields.gasUrl = { stringValue: currentGasUrl || "" };
      fieldPaths.push("gasUrl");
    }
    if (currentSpreadsheetId || forceClear) {
      fields.spreadsheetId = { stringValue: currentSpreadsheetId || "" };
      fieldPaths.push("spreadsheetId");
    }
    if (currentGasDriveUrl || forceClear) {
      fields.gasDriveUrl = { stringValue: currentGasDriveUrl || "" };
      fieldPaths.push("gasDriveUrl");
    }

    const body = { fields };
    const maskParams = fieldPaths.map(p => `updateMask.fieldPaths=${p}`).join("&");
    const keyParam = FIREBASE_API_KEY ? `&key=${FIREBASE_API_KEY}` : "";
    const patchUrl = `https://firestore.googleapis.com/v1/projects/${FIREBASE_PROJECT_ID}/databases/(default)/documents/system_config/global?${maskParams}${keyParam}`;
    
    const res = await fetch(patchUrl, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body)
    });
    
    if (res.ok) {
      console.log(`[SERVER FIRESTORE] Synced connection config (gasUrl: ${currentGasUrl}, spreadsheetId: ${currentSpreadsheetId}, gasDriveUrl: ${currentGasDriveUrl}) to Firestore.`);
      cachedFsConfig = { gasUrl: currentGasUrl, spreadsheetId: currentSpreadsheetId, gasDriveUrl: currentGasDriveUrl };
      lastFsFetchTime = Date.now();
    } else {
      const text = await res.text();
      if (!handleFirestoreError(res.status, text)) {
        console.warn("[SERVER FIRESTORE] Auto-sync PATCH failed:", text);
      }
    }
  } catch (e: any) {
    if (isFirestoreAvailable) {
      console.error("[SERVER FIRESTORE] Error auto-syncing config to Firestore:", e.message);
    }
  }
}

// ==========================================
// INTEGRATED LOCAL FILESYSTEM DATABASE ENGINE
// ==========================================
const LOCAL_DB_FILE = path.join(process.cwd(), ".local_db.json");

// Strict data validator & sanitizer for Endline Quality to guarantee 0% data error
function sanitizeEndlineData(db: any) {
  if (!db || !Array.isArray(db.endline_reports)) return;
  db.workorders = db.workorders || [];
  
  const passSums: { [wo: string]: number } = {};
  
  db.endline_reports.forEach((r: any) => {
    const woIdentifier = String(r.wo || r.workorderNumber || '').trim().toUpperCase();
    if (!woIdentifier) return;
    
    const matchedWO = db.workorders.find((w: any) => 
      String(w.workorderNumber || '').trim().toUpperCase() === woIdentifier ||
      String(w.id || '').trim().toUpperCase() === woIdentifier
    );
    const targetQty = Number(matchedWO?.quantity || matchedWO?.orderQty || r.totalQty || 0);
    
    if (targetQty > 0) {
      const currentPassed = passSums[woIdentifier] || 0;
      const allowed = Math.max(0, targetQty - currentPassed);
      let pQty = Number(r.passQty) || 0;
      
      // Strict cap: Cumulative passed pieces cannot exceed the workorder order quantity (prevents 140 pcs bug)
      if (pQty > allowed) {
        pQty = allowed;
        r.passQty = String(pQty);
        if (Number(r.checkedQty) > 0 && Number(r.checkedQty) > pQty) {
          r.checkedQty = String(Math.max(pQty, Number(r.reworkQty || 0) + Number(r.failQty || 0)));
        }
      }
      
      passSums[woIdentifier] = currentPassed + pQty;
      r.totalQty = String(targetQty);
      r.openQty = String(Math.max(0, targetQty - passSums[woIdentifier]));
      
      // If workorder reached 100%, automatically move status to AQL
      if (passSums[woIdentifier] >= targetQty) {
        r.moveToAQL = true;
        if (matchedWO && matchedWO.status !== 'FINAL' && matchedWO.status !== 'COMPLETED') {
          matchedWO.status = 'AQL';
        }
      }
    }
  });
}

let cachedLocalDb: any = null;
let pendingDiskWriteTimer: NodeJS.Timeout | null = null;

function scheduleLocalDbWrite(data: any) {
  cachedLocalDb = data;
  if (pendingDiskWriteTimer) {
    clearTimeout(pendingDiskWriteTimer);
  }
  pendingDiskWriteTimer = setTimeout(() => {
    pendingDiskWriteTimer = null;
    fs.promises.writeFile(LOCAL_DB_FILE, JSON.stringify(data), 'utf8').catch((e: any) => {
      console.error("[LOCAL DB] Async write warning:", e?.message);
    });
  }, 350);
}

function normalizeDbSettingsShape(parsed: any) {
  if (!parsed || !parsed.settings || typeof parsed.settings !== 'object') return;
  for (const k of Object.keys(parsed.settings)) {
    const entry = parsed.settings[k];
    if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
      parsed.settings[k] = compactSettingsObject(entry, false);
    }
  }
  parsed.settings.SETTINGS = parsed.settings.SETTINGS || {};
  parsed.settings.GLOBAL = parsed.settings.GLOBAL || {};
  parsed.settings.ITEMS = parsed.settings.ITEMS || parsed.settings.SETTINGS.ITEMS || parsed.settings.GLOBAL.ITEMS || [];
  parsed.settings.SUPPLIERS = parsed.settings.SUPPLIERS || parsed.settings.SUPPLIER || parsed.settings.SETTINGS.SUPPLIERS || parsed.settings.SETTINGS.SUPPLIER || [];
  parsed.settings.SUPPLIER = parsed.settings.SUPPLIERS;
  delete parsed.settings.ITEM;
  delete parsed.settings['ITEM NAME'];
  delete parsed.settings.ITEM_NAME;
  delete parsed.settings['SUPPLIER NAME'];
  delete parsed.settings.SUPPLIER_NAME;
  parsed.settings.SETTINGS.ITEMS = parsed.settings.ITEMS;
  parsed.settings.SETTINGS.SUPPLIERS = parsed.settings.SUPPLIERS;
  parsed.settings.SETTINGS.SUPPLIER = parsed.settings.SUPPLIERS;
  parsed.settings.GLOBAL.ITEMS = parsed.settings.ITEMS;
  parsed.settings.GLOBAL.SUPPLIERS = parsed.settings.SUPPLIERS;
  parsed.settings.GLOBAL.SUPPLIER = parsed.settings.SUPPLIERS;
}

function readLocalDb(): any {
  if (cachedLocalDb) {
    return cachedLocalDb;
  }
  try {
    if (fs.existsSync(LOCAL_DB_FILE)) {
      const content = fs.readFileSync(LOCAL_DB_FILE, 'utf8');
      if (content && content.trim() !== "") {
        const parsed = JSON.parse(content);
        if (parsed && typeof parsed === 'object') {
          parsed.users = parsed.users || [];
          parsed.workorders = parsed.workorders || [];
          parsed.material_reports = parsed.material_reports || [];
          parsed.cutting_reports = parsed.cutting_reports || [];
          parsed.sewing_reports = parsed.sewing_reports || [];
          parsed.endline_reports = parsed.endline_reports || [];
          parsed.aql_reports = parsed.aql_reports || [];
          parsed.final_reports = parsed.final_reports || [];
          parsed.rework_reports = parsed.rework_reports || [];
          parsed.reports_sop = parsed.reports_sop || [];
          parsed.customer_complaints = parsed.customer_complaints || [];
          parsed.zone = parsed.zone || [];
          parsed.settings = parsed.settings || {};
          parsed.admin_logs = parsed.admin_logs || [];
          parsed.maintenance = parsed.maintenance || {
            enabled: false,
            message: 'System is currently undergoing scheduled maintenance. Please check back shortly.',
            setAt: '',
            setBy: ''
          };

          // Ensure only emergency admin fallback if user table is completely empty on disk
          if (parsed.users.length === 0 && INITIAL_DB?.users?.length > 0) {
            parsed.users = JSON.parse(JSON.stringify(INITIAL_DB.users));
          }
          if ((!parsed.settings || Object.keys(parsed.settings).length === 0) && INITIAL_DB?.settings) {
            parsed.settings = JSON.parse(JSON.stringify(INITIAL_DB.settings));
          }

          normalizeDbSettingsShape(parsed);
          parsed._pending_ids = parsed._pending_ids || {};
          sanitizeEndlineData(parsed);
          cachedLocalDb = parsed;
          return parsed;
        }
      }
    }
  } catch (e) {
    console.error("[LOCAL DB] Error reading local db:", e);
  }
  
  // Seed database from INITIAL_DB (containing real September 23 production data)
  const seed = JSON.parse(JSON.stringify(INITIAL_DB));
  seed.maintenance = seed.maintenance || {
    enabled: false,
    message: 'System is currently undergoing scheduled maintenance. Please check back shortly.',
    setAt: '',
    setBy: ''
  };
  cachedLocalDb = seed;
  writeLocalDb(seed);
  return seed;
}

// In-memory active presence tracker
interface ActiveUserRecord {
  id: string;
  userCode: string;
  username: string;
  role: string;
  zone: string;
  location: string;
  lastSeen: number;
}

const activeUsers = new Map<string, ActiveUserRecord>();

function registerUserPresence(userData: any) {
  if (!userData || typeof userData !== 'object') return;
  const rawCode = userData.userCode || userData.username || '';
  const userCode = String(rawCode).trim().toUpperCase();
  if (!userCode || userCode === 'LOGIN' || userCode === 'GUEST') return;

  const record: ActiveUserRecord = {
    id: userCode,
    userCode,
    username: String(userData.username || userCode),
    role: String(userData.role || 'USER').toUpperCase(),
    zone: String(userData.zone || userData.location || 'ALL'),
    location: String(userData.location || userData.zone || 'ALL'),
    lastSeen: Date.now()
  };

  activeUsers.set(userCode, record);

  // Update in-memory DB presence map without synchronous disk I/O
  try {
    const db = readLocalDb();
    db.presence = db.presence || {};
    db.presence[userCode] = record;
    const cutoff = Date.now() - 5 * 60 * 1000;
    for (const [k, v] of Object.entries(db.presence as Record<string, any>)) {
      if (!v || !v.lastSeen || v.lastSeen < cutoff) {
        delete db.presence[k];
      }
    }
  } catch (e) {}
}

function getOnlineUsersList(): ActiveUserRecord[] {
  const now = Date.now();
  const threshold = 3 * 60 * 1000; // active within the last 3 minutes
  const userMap = new Map<string, ActiveUserRecord>();

  // 1. Load from file presence cache
  try {
    const db = readLocalDb();
    if (db.presence && typeof db.presence === 'object') {
      for (const [key, record] of Object.entries(db.presence as Record<string, any>)) {
        if (record && record.lastSeen && (now - record.lastSeen <= threshold)) {
          userMap.set(key.toUpperCase(), record as ActiveUserRecord);
        }
      }
    }
  } catch (e) {}

  // 2. Merge with memory map
  for (const [key, record] of activeUsers.entries()) {
    if (now - record.lastSeen <= threshold) {
      userMap.set(key.toUpperCase(), record);
    } else {
      activeUsers.delete(key);
    }
  }

  // 3. Ensure at least current admin is listed if map empty
  if (userMap.size === 0) {
    const adminRecord: ActiveUserRecord = {
      id: 'A001',
      userCode: 'A001',
      username: 'admin',
      role: 'ADMIN',
      zone: 'ALL',
      location: 'SYSTEM',
      lastSeen: now
    };
    userMap.set('A001', adminRecord);
  }

  return Array.from(userMap.values());
}

/**
 * Resilient helper to match a database record against a target zone.
 * Prevents reports or workorders from disappearing when a zone or unit filter is active.
 */
function isRecordMatchingZone(r: any, targetZone: string, zoneRows: any[] = [], workorders: any[] = []): boolean {
  if (!r) return false;
  if (!targetZone || targetZone === 'ALL' || targetZone === 'SELECT...' || targetZone === '') return true;

  const clean = (s: string) => String(s || '').trim().toUpperCase().replace(/^(ZONE|UNIT|MODULE|ZMAP)[-\s]*/i, '').replace(/[^A-Z0-9]/g, '');
  const cTarget = clean(targetZone);
  if (!cTarget || cTarget === 'ALL') return true;

  let rZone = String(r.zone || r.location || '').trim().toUpperCase();
  let rUnit = String(r.unit || '').trim().toUpperCase();

  // If zone missing on record, attempt resolution from associated workorder
  if (!rZone && (r.workorderNumber || r.wo) && Array.isArray(workorders) && workorders.length > 0) {
    const targetWo = String(r.workorderNumber || r.wo).trim();
    const matchWo = workorders.find((w: any) => String(w.workorderNumber || w.wo || w.id).trim() === targetWo);
    if (matchWo) {
      rZone = String(matchWo.zone || matchWo.location || '').trim().toUpperCase();
      if (!rUnit) rUnit = String(matchWo.unit || '').trim().toUpperCase();
    }
  }

  // If still no zone, check if unit can resolve zone via zone mappings
  if (!rZone && rUnit && Array.isArray(zoneRows) && zoneRows.length > 0) {
    const cUnit = clean(rUnit);
    const matchedZm = zoneRows.find((zm: any) => {
      const u = clean(zm.unit || '');
      return u && (u === cUnit || u.includes(cUnit) || cUnit.includes(u));
    });
    if (matchedZm && matchedZm.zone) {
      rZone = String(matchedZm.zone || '').trim().toUpperCase();
    }
  }

  const KNOWN_ZONES = ['KERALA', 'TIRUPUR', 'BANGALORE'];
  const cZone = clean(rZone);
  const cUnit = clean(rUnit);

  // If the record is explicitly assigned to a known zone and target is a different known zone, it cannot match
  if (cZone && KNOWN_ZONES.includes(cZone) && KNOWN_ZONES.includes(cTarget) && cZone !== cTarget) {
    return false;
  }

  // Direct exact zone or unit match
  if (rZone === targetZone || rUnit === targetZone) return true;
  if (cZone && cZone === cTarget) return true;
  if (cUnit && cUnit === cTarget) return true;

  // Substring match for non-trivial strings (length >= 3)
  if (cZone && cZone.length >= 3 && (cZone.includes(cTarget) || cTarget.includes(cZone))) return true;
  if (cUnit && cUnit.length >= 3 && (cUnit.includes(cTarget) || cTarget.includes(cUnit))) return true;

  // Check zone mappings: if the record's unit belongs to the target zone
  if (Array.isArray(zoneRows) && zoneRows.length > 0) {
    for (const zm of zoneRows) {
      const zmZone = clean(zm.zone || zm.id || '');
      const zmUnit = clean(zm.unit || '');
      // Guard: zmUnit MUST be non-empty string to avoid matching all records
      if (zmZone === cTarget && zmUnit && cUnit && (zmUnit === cUnit || zmUnit.includes(cUnit) || cUnit.includes(zmUnit))) {
        return true;
      }
      if (zmUnit === cTarget && zmZone && cZone && (zmZone === cZone || zmZone.includes(cZone) || cZone.includes(zmZone))) {
        return true;
      }
    }
  }

  return false;
}

function _obsoleteMockData() {
  const seed = {
    users: [
      { userCode: "U001", username: "user1", password: "pass1", role: "USER", location: "SYSTEM", restrictions: [], canDownload: true },
      { userCode: "A001", username: "admin", password: "admin123", role: "ADMIN", location: "SYSTEM", restrictions: [], canDownload: true },
      { userCode: "W001", username: "wo1", password: "123", role: "WORKORDER", location: "SYSTEM", restrictions: [], canDownload: true }
    ],
    workorders: [],
    material_reports: [
      {
        id: "mat-mock-1",
        zone: "KERALA",
        receivedDate: "2026-06-15",
        checkingDate: "2026-06-16",
        grn: "GRN-1002",
        billNo: "BL-9878",
        supplierName: "Fabric Corp",
        itemName: "100% Cotton Single Jersey",
        style: "Polo Shirt",
        receivedQuantity: 5000,
        checkedQuantity: 500,
        passQuantity: 492,
        rejectedQuantity: 8,
        itemRemarks: "Minor shading variations near selvedge area.",
        generalRemarks: "Approved for production with visual guidelines.",
        inspector: "admin",
        timestamp: "2026-06-16T09:00:00.000Z"
      }
    ] as any[],
    cutting_reports: [
      {
        id: "cut-mock-1",
        zone: "KERALA",
        checkingDate: "2026-06-16",
        workorderNumber: "WO-001",
        wo: "WO-001",
        style: "Polo Shirt",
        color: "BLACK",
        size: "M",
        totalQty: 1000,
        checkedQty: 100,
        passQty: 99,
        reworkQty: 0,
        failQty: 1,
        remarks: "Perfect edge clean cut. One piece was rejected due to knit flaw.",
        inspector: "admin",
        timestamp: "2026-06-16T14:30:00.000Z"
      }
    ] as any[],
    sewing_reports: [
      // John Doe (KERALA, Round 1-8)
      {
        id: "sew-mock-01",
        zone: "KERALA",
        wo: "WO-001",
        workorderNumber: "WO-001",
        checkingDate: "2026-06-17",
        date: "2026-06-17",
        worker: "John Doe",
        machine: "M-01",
        round: "9 TO 10",
        roundIndex: 1,
        checkedQty: 50,
        pcsChecked: 50,
        complaintPcs: 0,
        failQty: 0,
        remarks: "Tension correct, seams clean.",
        item: "100% Cotton Single Jersey",
        itemName: "100% Cotton Single Jersey",
        style: "Polo Shirt",
        color: "BLACK",
        size: "M",
        line: "Line-1",
        unit: "UNIT A",
        inspector: "admin",
        timestamp: "2026-06-17T09:15:00.000Z"
      },
      {
        id: "sew-mock-02",
        zone: "KERALA",
        wo: "WO-001",
        workorderNumber: "WO-001",
        checkingDate: "2026-06-17",
        date: "2026-06-17",
        worker: "John Doe",
        machine: "M-01",
        round: "10 TO 11",
        roundIndex: 2,
        checkedQty: 48,
        pcsChecked: 48,
        complaintPcs: 1,
        failQty: 1,
        remarks: "1 puckering issue corrected on button placket.",
        item: "100% Cotton Single Jersey",
        itemName: "100% Cotton Single Jersey",
        style: "Polo Shirt",
        color: "BLACK",
        size: "M",
        line: "Line-1",
        unit: "UNIT A",
        inspector: "admin",
        timestamp: "2026-06-17T10:20:00.000Z"
      },
      {
        id: "sew-mock-03",
        zone: "KERALA",
        wo: "WO-001",
        workorderNumber: "WO-001",
        checkingDate: "2026-06-17",
        date: "2026-06-17",
        worker: "John Doe",
        machine: "M-01",
        round: "11 TO 12",
        roundIndex: 3,
        checkedQty: 52,
        pcsChecked: 52,
        complaintPcs: 0,
        failQty: 0,
        remarks: "All stitches perfectly aligned.",
        item: "100% Cotton Single Jersey",
        itemName: "100% Cotton Single Jersey",
        style: "Polo Shirt",
        color: "BLACK",
        size: "M",
        line: "Line-1",
        unit: "UNIT A",
        inspector: "admin",
        timestamp: "2026-06-17T11:22:00.000Z"
      },
      {
        id: "sew-mock-04",
        zone: "KERALA",
        wo: "WO-001",
        workorderNumber: "WO-001",
        checkingDate: "2026-06-17",
        date: "2026-06-17",
        worker: "John Doe",
        machine: "M-01",
        round: "12 TO 1.30",
        roundIndex: 4,
        checkedQty: 50,
        pcsChecked: 50,
        complaintPcs: 0,
        failQty: 0,
        remarks: "Running steady.",
        item: "100% Cotton Single Jersey",
        itemName: "100% Cotton Single Jersey",
        style: "Polo Shirt",
        color: "BLACK",
        size: "M",
        line: "Line-1",
        unit: "UNIT A",
        inspector: "admin",
        timestamp: "2026-06-17T12:35:00.000Z"
      },
      {
        id: "sew-mock-05",
        zone: "KERALA",
        wo: "WO-001",
        workorderNumber: "WO-001",
        checkingDate: "2026-06-17",
        date: "2026-06-17",
        worker: "John Doe",
        machine: "M-01",
        round: "1.30 TO 2.30",
        roundIndex: 5,
        checkedQty: 49,
        pcsChecked: 49,
        complaintPcs: 2,
        failQty: 2,
        remarks: "2 skipped stitches, machine needle replaced.",
        item: "100% Cotton Single Jersey",
        itemName: "100% Cotton Single Jersey",
        style: "Polo Shirt",
        color: "BLACK",
        size: "M",
        line: "Line-1",
        unit: "UNIT A",
        inspector: "admin",
        timestamp: "2026-06-17T14:10:00.000Z"
      },
      {
        id: "sew-mock-06",
        zone: "KERALA",
        wo: "WO-001",
        workorderNumber: "WO-001",
        checkingDate: "2026-06-17",
        date: "2026-06-17",
        worker: "John Doe",
        machine: "M-01",
        round: "2.30 TO 3.30",
        roundIndex: 6,
        checkedQty: 51,
        pcsChecked: 51,
        complaintPcs: 0,
        failQty: 0,
        remarks: "Machine operating smoothly.",
        item: "100% Cotton Single Jersey",
        itemName: "100% Cotton Single Jersey",
        style: "Polo Shirt",
        color: "BLACK",
        size: "M",
        line: "Line-1",
        unit: "UNIT A",
        inspector: "admin",
        timestamp: "2026-06-17T15:05:00.000Z"
      },
      {
        id: "sew-mock-07",
        zone: "KERALA",
        wo: "WO-001",
        workorderNumber: "WO-001",
        checkingDate: "2026-06-17",
        date: "2026-06-17",
        worker: "John Doe",
        machine: "M-01",
        round: "3.30 TO 4.30",
        roundIndex: 7,
        checkedQty: 47,
        pcsChecked: 47,
        complaintPcs: 0,
        failQty: 0,
        remarks: "Consistent quality.",
        item: "100% Cotton Single Jersey",
        itemName: "100% Cotton Single Jersey",
        style: "Polo Shirt",
        color: "BLACK",
        size: "M",
        line: "Line-1",
        unit: "UNIT A",
        inspector: "admin",
        timestamp: "2026-06-17T16:15:00.000Z"
      },
      {
        id: "sew-mock-08",
        zone: "KERALA",
        wo: "WO-001",
        workorderNumber: "WO-001",
        checkingDate: "2026-06-17",
        date: "2026-06-17",
        worker: "John Doe",
        machine: "M-01",
        round: "4.30 TO 5.30",
        roundIndex: 8,
        checkedQty: 50,
        pcsChecked: 50,
        complaintPcs: 0,
        failQty: 0,
        remarks: "End of day round complete.",
        item: "100% Cotton Single Jersey",
        itemName: "100% Cotton Single Jersey",
        style: "Polo Shirt",
        color: "BLACK",
        size: "M",
        line: "Line-1",
        unit: "UNIT A",
        inspector: "admin",
        timestamp: "2026-06-17T17:15:00.000Z"
      },
      
      // Jane Smith (KERALA, Round 1-8)
      {
        id: "sew-mock-09",
        zone: "KERALA",
        wo: "WO-001",
        workorderNumber: "WO-001",
        checkingDate: "2026-06-17",
        date: "2026-06-17",
        worker: "Jane Smith",
        machine: "M-02",
        round: "9 TO 10",
        roundIndex: 1,
        checkedQty: 60,
        pcsChecked: 60,
        complaintPcs: 0,
        failQty: 0,
        remarks: "Collar hemming high precision.",
        item: "100% Cotton Single Jersey",
        itemName: "100% Cotton Single Jersey",
        style: "Polo Shirt",
        color: "BLACK",
        size: "M",
        line: "Line-1",
        unit: "UNIT A",
        inspector: "admin",
        timestamp: "2026-06-17T09:18:00.000Z"
      },
      {
        id: "sew-mock-10",
        zone: "KERALA",
        wo: "WO-001",
        workorderNumber: "WO-001",
        checkingDate: "2026-06-17",
        date: "2026-06-17",
        worker: "Jane Smith",
        machine: "M-02",
        round: "10 TO 11",
        roundIndex: 2,
        checkedQty: 58,
        pcsChecked: 58,
        complaintPcs: 0,
        failQty: 0,
        remarks: "All OK.",
        item: "100% Cotton Single Jersey",
        itemName: "100% Cotton Single Jersey",
        style: "Polo Shirt",
        color: "BLACK",
        size: "M",
        line: "Line-1",
        unit: "UNIT A",
        inspector: "admin",
        timestamp: "2026-06-17T10:24:00.000Z"
      },
      {
        id: "sew-mock-11",
        zone: "KERALA",
        wo: "WO-001",
        workorderNumber: "WO-001",
        checkingDate: "2026-06-17",
        date: "2026-06-17",
        worker: "Jane Smith",
        machine: "M-02",
        round: "11 TO 12",
        roundIndex: 3,
        checkedQty: 61,
        pcsChecked: 61,
        complaintPcs: 0,
        failQty: 0,
        remarks: "Knit stitch tightness standard.",
        item: "100% Cotton Single Jersey",
        itemName: "100% Cotton Single Jersey",
        style: "Polo Shirt",
        color: "BLACK",
        size: "M",
        line: "Line-1",
        unit: "UNIT A",
        inspector: "admin",
        timestamp: "2026-06-17T11:25:00.000Z"
      },
      {
        id: "sew-mock-12",
        zone: "KERALA",
        wo: "WO-001",
        workorderNumber: "WO-001",
        checkingDate: "2026-06-17",
        date: "2026-06-17",
        worker: "Jane Smith",
        machine: "M-02",
        round: "12 TO 1.30",
        roundIndex: 4,
        checkedQty: 59,
        pcsChecked: 59,
        complaintPcs: 1,
        failQty: 1,
        remarks: "1 raw edge detected and sent for touchup.",
        item: "100% Cotton Single Jersey",
        itemName: "100% Cotton Single Jersey",
        style: "Polo Shirt",
        color: "BLACK",
        size: "M",
        line: "Line-1",
        unit: "UNIT A",
        inspector: "admin",
        timestamp: "2026-06-17T12:43:00.000Z"
      },
      {
        id: "sew-mock-13",
        zone: "KERALA",
        wo: "WO-001",
        workorderNumber: "WO-001",
        checkingDate: "2026-06-17",
        date: "2026-06-17",
        worker: "Jane Smith",
        machine: "M-02",
        round: "1.30 TO 2.30",
        roundIndex: 5,
        checkedQty: 62,
        pcsChecked: 62,
        complaintPcs: 0,
        failQty: 0,
        remarks: "Excellent high-efficiency production.",
        item: "100% Cotton Single Jersey",
        itemName: "100% Cotton Single Jersey",
        style: "Polo Shirt",
        color: "BLACK",
        size: "M",
        line: "Line-1",
        unit: "UNIT A",
        inspector: "admin",
        timestamp: "2026-06-17T14:15:00.000Z"
      },
      {
        id: "sew-mock-14",
        zone: "KERALA",
        wo: "WO-001",
        workorderNumber: "WO-001",
        checkingDate: "2026-06-17",
        date: "2026-06-17",
        worker: "Jane Smith",
        machine: "M-02",
        round: "2.30 TO 3.30",
        roundIndex: 6,
        checkedQty: 60,
        pcsChecked: 60,
        complaintPcs: 0,
        failQty: 0,
        remarks: "Operations clean.",
        item: "100% Cotton Single Jersey",
        itemName: "100% Cotton Single Jersey",
        style: "Polo Shirt",
        color: "BLACK",
        size: "M",
        line: "Line-1",
        unit: "UNIT A",
        inspector: "admin",
        timestamp: "2026-06-17T15:10:00.000Z"
      },
      {
        id: "sew-mock-15",
        zone: "KERALA",
        wo: "WO-001",
        workorderNumber: "WO-001",
        checkingDate: "2026-06-17",
        date: "2026-06-17",
        worker: "Jane Smith",
        machine: "M-02",
        round: "3.30 TO 4.30",
        roundIndex: 7,
        checkedQty: 57,
        pcsChecked: 57,
        complaintPcs: 0,
        failQty: 0,
        remarks: "Stitches are secure and uniform.",
        item: "100% Cotton Single Jersey",
        itemName: "100% Cotton Single Jersey",
        style: "Polo Shirt",
        color: "BLACK",
        size: "M",
        line: "Line-1",
        unit: "UNIT A",
        inspector: "admin",
        timestamp: "2026-06-17T16:20:00.000Z"
      },
      {
        id: "sew-mock-16",
        zone: "KERALA",
        wo: "WO-001",
        workorderNumber: "WO-001",
        checkingDate: "2026-06-17",
        date: "2026-06-17",
        worker: "Jane Smith",
        machine: "M-02",
        round: "4.30 TO 5.30",
        roundIndex: 8,
        checkedQty: 61,
        pcsChecked: 61,
        complaintPcs: 0,
        failQty: 0,
        remarks: "Completed daily rounds. Total inspected: 477, defects: 1.",
        item: "100% Cotton Single Jersey",
        itemName: "100% Cotton Single Jersey",
        style: "Polo Shirt",
        color: "BLACK",
        size: "M",
        line: "Line-1",
        unit: "UNIT A",
        inspector: "admin",
        timestamp: "2026-06-17T17:20:00.000Z"
      }
    ] as any[],
    endline_reports: [
      {
        id: "end-mock-1",
        zone: "KERALA",
        checkingDate: "2026-06-17",
        workorderNumber: "WO-001",
        wo: "WO-001",
        style: "Polo Shirt",
        color: "BLACK",
        size: "M",
        line: "Line-1",
        unit: "UNIT A",
        totalQty: 1000,
        openQty: 800,
        checkedQty: 150,
        passQty: 146,
        reworkQty: 3,
        failQty: 1,
        worker: "John Doe",
        operation: "Collar Attachment",
        defect: "Broken Stitch",
        machineWorker: "M-01 / John Doe",
        remarks: "3 broken stitches sent for rework. 1 failed piece due to small drop stitch holes.",
        inspector: "admin",
        timestamp: "2026-06-17T18:00:00.000Z"
      }
    ] as any[],
    aql_reports: [
      {
        id: "aql-mock-1",
        zone: "KERALA",
        checkingDate: "2026-06-17",
        workorderNumber: "WO-001",
        wo: "WO-001",
        style: "Polo Shirt",
        color: "BLACK",
        size: "L",
        totalQty: 2000,
        sampleSize: 125,
        allowedDefects: 5,
        foundDefects: 2,
        status: "PASS",
        remarks: "Loose threads and slightly puckering found, inside acceptable limits under AQL 2.5.",
        inspector: "admin",
        timestamp: "2026-06-17T16:45:00.000Z"
      }
    ] as any[],
    final_reports: [
      {
        id: "fin-mock-1",
        zone: "KERALA",
        checkingDate: "2026-06-17",
        workorderNumber: "WO-001",
        wo: "WO-001",
        style: "Polo Shirt",
        color: "BLACK",
        size: "L",
        totalQty: 5000,
        checkedQty: 315,
        cartonsChecked: 15,
        passedQty: 311,
        rejectedQty: 4,
        status: "PASS",
        remarks: "Cartons properly labeled. Pass status declared. Overall audit successfully cleared with minor shade guidelines.",
        inspector: "admin",
        timestamp: "2026-06-17T17:30:00.000Z"
      }
    ] as any[],
    rework_reports: [] as any[],
    reports_sop: [] as any[],
    customer_complaints: [
      {
        id: "cc-demo-101",
        dateTime: "2026-06-18T10:30",
        customerName: "Trendline Garments & Retail Ltd",
        style: "Polo Shirt - Summer Collection",
        size: "M",
        complaintDetails: "Collar seam unraveled after single wear, with minor drop stitch hole near right shoulder join.",
        pcsCount: 3,
        immediateAction: "Replaced customer piece from reserve stock and segregated batch.",
        rootCause: "Improper needle tension on Line-1 machine M-01 during morning shift.",
        correctiveAction: "Re-calibrated feed-dog and changed needle size to 11/75 Ballpoint.",
        pendingAction: "100% audit of remaining 250 pcs in warehouse.",
        effectiveAfterThreeMonths: "Implemented weekly machine tension calibration checklist.",
        closedOn: "",
        status: "OPEN",
        createdBy: "admin",
        zone: "KERALA",
        timestamp: "2026-06-18T10:30:00.000Z",
        images: [
          {
            name: "Collar_Defect_CloseUp.jpg",
            url: "https://images.unsplash.com/photo-1598033129183-c4f50c736f10?w=1000&auto=format&fit=crop&q=80",
            previewUrl: "https://images.unsplash.com/photo-1598033129183-c4f50c736f10?w=1000&auto=format&fit=crop&q=80",
            downloadUrl: "https://images.unsplash.com/photo-1598033129183-c4f50c736f10?w=1000&auto=format&fit=crop&q=80"
          },
          {
            name: "Shoulder_Stitch_Defect.jpg",
            url: "https://images.unsplash.com/photo-1521572267360-ee0c2909d518?w=1000&auto=format&fit=crop&q=80",
            previewUrl: "https://images.unsplash.com/photo-1521572267360-ee0c2909d518?w=1000&auto=format&fit=crop&q=80",
            downloadUrl: "https://images.unsplash.com/photo-1521572267360-ee0c2909d518?w=1000&auto=format&fit=crop&q=80"
          }
        ]
      },
      {
        id: "cc-demo-102",
        dateTime: "2026-06-19T14:15",
        customerName: "CityStyle Apparel Co.",
        style: "Crewneck T-Shirt Classic",
        size: "L",
        complaintDetails: "Color bleeding observed on contrasting rib band after initial cold wash.",
        pcsCount: 5,
        immediateAction: "Issued immediate credit note and recalled remaining display samples.",
        rootCause: "Dye fixation chemical ratio deviation in supplier lot BL-9878.",
        correctiveAction: "Returned affected fabric rolls to supplier and enforced wash fastness test protocol.",
        pendingAction: "Supplier credit settlement confirmation.",
        effectiveAfterThreeMonths: "Mandatory 4-grade wash fastness test report before cutting approval.",
        closedOn: "2026-06-25T11:00",
        status: "CLOSED",
        createdBy: "admin",
        zone: "KERALA",
        timestamp: "2026-06-19T14:15:00.000Z",
        images: [
          {
            name: "Rib_Band_Shading.jpg",
            url: "https://images.unsplash.com/photo-1503342217505-b0a15ec3261c?w=1000&auto=format&fit=crop&q=80",
            previewUrl: "https://images.unsplash.com/photo-1503342217505-b0a15ec3261c?w=1000&auto=format&fit=crop&q=80",
            downloadUrl: "https://images.unsplash.com/photo-1503342217505-b0a15ec3261c?w=1000&auto=format&fit=crop&q=80"
          }
        ]
      }
    ] as any[],
    zone: [
      { id: "zmap-1", zone: "KERALA", unit: "UNIT A", worker: "JOHN DOE", timestamp: new Date().toISOString() },
      { id: "zmap-2", zone: "KERALA", unit: "UNIT A", worker: "JANE SMITH", timestamp: new Date().toISOString() }
    ] as any[],
    admin_logs: [
      { timestamp: new Date().toISOString(), module: "SYSTEM", action: "BOOT", details: "Local fallback database initialized successfully", admin: "SYSTEM" }
    ],
    settings: {
      "GLOBAL": {
        "ZONE": ["KERALA"],
        "SUPPLIER": ["Fabric Corp", "Yarn Trade Ltd", "Button & Co"],
        "ITEMS": ["100% Cotton Single Jersey", "TC Fleece", "Rib 1x1"],
        "COLOR": ["BLACK", "WHITE", "NAVY BLUE", "MELANGE GREY"],
        "DEFECTS": ["Hole", "Stain", "Shading", "Skew", "Drop Stitch", "Puckering", "Broken Stitch", "Uncut Thread"],
        "WORKERS": ["John Doe", "Jane Smith", "Sam Wilson"],
        "MACHINE": ["M-01", "M-02", "M-03"],
        "OPERATION": ["Front Collar Stitching", "Sleeve Attachment", "Hemming"],
        "SIZE": ["S", "M", "L", "XL", "XXL"],
        "CUPSIZE": ["A", "B", "C", "D"],
        "UNIT": ["KG", "MTR", "YARD", "PCS"],
        "LINE": ["Line-1", "Line-2", "Line-3"]
      }
    } as Record<string, any>
  };
  return seed;
}

const TABLES = [
  'users',
  'workorders',
  'material_reports',
  'cutting_reports',
  'sewing_reports',
  'endline_reports',
  'aql_reports',
  'final_reports',
  'rework_reports',
  'reports_sop',
  'customer_complaints',
  'settings',
  'zone',
  'maintenance',
  'admin_logs'
];

let lastPushedData: { [key: string]: string } = {};

async function pushTableToFirestore(table: string, data: any) {
  if (!isFirestoreAvailable || !FIREBASE_API_KEY || !FIREBASE_PROJECT_ID) {
    return;
  }
  try {
    const jsonStr = JSON.stringify(data);
    if (lastPushedData[table] === jsonStr) {
      return;
    }
    lastPushedData[table] = jsonStr;
    const keyParam = FIREBASE_API_KEY ? `&key=${FIREBASE_API_KEY}` : "";
    const url = `https://firestore.googleapis.com/v1/projects/${FIREBASE_PROJECT_ID}/databases/(default)/documents/system_config/db_${table}?updateMask.fieldPaths=json${keyParam}`;
    const fields = { json: { stringValue: jsonStr } };
    const res = await fetch(url, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ fields })
    });
    if (res.ok) {
      console.log(`[FIRESTORE PUSH] Synced table ${table} to Firestore cloud database.`);
    } else {
      const text = await res.text();
      if (!handleFirestoreError(res.status, text)) {
        console.warn(`[FIRESTORE PUSH] Failed to sync table ${table}:`, text);
      }
    }
  } catch (e: any) {
    if (isFirestoreAvailable) {
      console.error(`[FIRESTORE PUSH] Error syncing table ${table}:`, e.message);
    }
  }
}

async function pullFromFirestore() {
  if (!isFirestoreAvailable || !FIREBASE_API_KEY || !FIREBASE_PROJECT_ID) {
    return;
  }
  let db: any = {};
  try {
    if (fs.existsSync(LOCAL_DB_FILE)) {
      db = JSON.parse(fs.readFileSync(LOCAL_DB_FILE, 'utf8'));
    }
  } catch (e) {}

  let changed = false;
  for (const table of TABLES) {
    if (!isFirestoreAvailable) break;
    try {
      const keyParam = FIREBASE_API_KEY ? `?key=${FIREBASE_API_KEY}` : "";
      const url = `https://firestore.googleapis.com/v1/projects/${FIREBASE_PROJECT_ID}/databases/(default)/documents/system_config/db_${table}${keyParam}`;
      const res = await fetch(url);
      if (res.ok) {
        const body: any = await res.json();
        const jsonStr = body.fields?.json?.stringValue;
        if (jsonStr) {
          const parsed = JSON.parse(jsonStr);
          if (Array.isArray(parsed) || typeof parsed === 'object') {
            db[table] = parsed;
            changed = true;
          }
        }
      } else {
        const text = await res.text();
        if (handleFirestoreError(res.status, text)) {
          break;
        }
      }
    } catch (e) {
      // Non-blocking, expected if document doesn't exist yet
    }
  }
  if (changed) {
    console.log("[FIRESTORE PULL] Local DB successfully updated and synchronized with Firestore cloud documents.");
    cachedLocalDb = db;
    scheduleLocalDbWrite(db);
  }
}

let lastPullTime = 0;
const PULL_INTERVAL = 15000; // 15 seconds

async function maybePullFromFirestore() {
  if (!isFirestoreAvailable) return;
  const now = Date.now();
  if (now - lastPullTime > PULL_INTERVAL) {
    lastPullTime = now;
    pullFromFirestore().catch(e => {
      if (isFirestoreAvailable) console.error("[BG PULL] Error:", e);
    });
  }
}

function writeLocalDb(data: any, clearReadCache: boolean = true) {
  try {
    if (clearReadCache) {
      clearApiReadCache();
    }
    normalizeDbSettingsShape(data);
    sanitizeEndlineData(data);
    scheduleLocalDbWrite(data);
    if (isFirestoreAvailable) {
      for (const table of TABLES) {
        if (data[table] !== undefined) {
          pushTableToFirestore(table, data[table]);
        }
      }
    }
  } catch (e) {
    console.error("[LOCAL DB] Error writing local db:", e);
  }
}

function getMasterCommonItems(db: any): string[] {
  if (Array.isArray(db?.settings?.ITEMS) && db.settings.ITEMS.length > 0) {
    return db.settings.ITEMS;
  }
  if (Array.isArray(db?.settings?.SETTINGS?.ITEMS) && db.settings.SETTINGS.ITEMS.length > 0) {
    return db.settings.SETTINGS.ITEMS;
  }
  if (Array.isArray(db?.material_reports) && db.material_reports.length > 0) {
    const list: string[] = Array.from(new Set(db.material_reports.map((m: any) => String(m.itemName || m.item || m.ITEMS || '').trim()).filter((s: string) => s && s !== 'ITEM 1' && s !== 'ITEM 2')));
    if (list.length > 0) {
      db.settings = db.settings || {};
      db.settings.ITEMS = list;
      return list;
    }
  }
  return [];
}

function getMasterCommonSuppliers(db: any): string[] {
  if (Array.isArray(db?.settings?.SUPPLIERS) && db.settings.SUPPLIERS.length > 0) {
    return db.settings.SUPPLIERS;
  }
  if (Array.isArray(db?.settings?.SUPPLIER) && db.settings.SUPPLIER.length > 0) {
    return db.settings.SUPPLIER;
  }
  if (Array.isArray(db?.settings?.SETTINGS?.SUPPLIER) && db.settings.SETTINGS.SUPPLIER.length > 0) {
    return db.settings.SETTINGS.SUPPLIER;
  }
  const supsFromUsers: string[] = [];
  (db?.users || []).forEach((u: any) => {
    let uS = u.userSettings;
    if (typeof uS === 'string') {
      try { uS = JSON.parse(uS); } catch (e) {}
    }
    const list = uS ? (uS.SUPPLIER || uS.SUPPLIERS || []) : [];
    if (Array.isArray(list) && list.length > 5) {
      supsFromUsers.push(...list);
    }
  });
  const unique: string[] = Array.from(new Set(supsFromUsers.map(s => String(s || '').trim()).filter(Boolean)));
  if (unique.length > 0) {
    db.settings = db.settings || {};
    db.settings.SUPPLIERS = unique;
    db.settings.SUPPLIER = unique;
    return unique;
  }
  return [];
}

function getDynamicSettingsForServer(settings: any, db: any): any {
  const finalSettings = { ...(settings || {}) };
  const zoneRows = db.zone || [];
  
  // Build a map of ZMAP-ID -> Human Name
  const zoneIdToNameMap = new Map<string, string>();
  for (const row of zoneRows) {
    const z = String(row.zone || '').trim().toUpperCase();
    const id = String(row.id || '').trim().toUpperCase();
    if (z.startsWith('ZMAP-') && id && !id.startsWith('ZMAP-')) {
      zoneIdToNameMap.set(z, id);
    } else if (id.startsWith('ZMAP-') && z && !z.startsWith('ZMAP-')) {
      zoneIdToNameMap.set(id, z);
    }
  }

  const dynamicZones = Array.from(
    new Set(
      zoneRows.map((z: any) => {
        let zVal = String(z.zone || '').trim().toUpperCase();
        if (zVal.startsWith('ZMAP-')) {
          zVal = zoneIdToNameMap.get(zVal) || zVal;
        }
        return zVal;
      }).filter((zVal: string) => zVal && !zVal.startsWith('ZMAP-'))
    )
  );

  const dynamicUnits = Array.from(
    new Set(
      zoneRows
        .filter((z: any) => String(z.unit || '').trim())
        .map((z: any) => String(z.unit || '').trim().toUpperCase())
        .filter(Boolean)
    )
  );
  finalSettings.ZONE = dynamicZones.length > 0 ? dynamicZones : (Array.isArray(finalSettings.ZONE) && finalSettings.ZONE.length > 0 ? finalSettings.ZONE : ZONES);
  finalSettings.ZONES = dynamicZones.length > 0 ? dynamicZones : (Array.isArray(finalSettings.ZONES) && finalSettings.ZONES.length > 0 ? finalSettings.ZONES : ZONES);
  finalSettings.UNIT = dynamicUnits.length > 0 ? dynamicUnits : (Array.isArray(finalSettings.UNIT) && finalSettings.UNIT.length > 0 ? finalSettings.UNIT : UNITS);
  finalSettings.UNITS = dynamicUnits.length > 0 ? dynamicUnits : (Array.isArray(finalSettings.UNITS) && finalSettings.UNITS.length > 0 ? finalSettings.UNITS : UNITS);

  const resolvedSuppliers = Array.isArray(finalSettings.SUPPLIERS) && finalSettings.SUPPLIERS.length > 0
    ? finalSettings.SUPPLIERS
    : (Array.isArray(finalSettings.SUPPLIER) && finalSettings.SUPPLIER.length > 0
      ? finalSettings.SUPPLIER
      : getMasterCommonSuppliers(db));
  finalSettings.SUPPLIER = resolvedSuppliers;
  finalSettings.SUPPLIERS = resolvedSuppliers;

  const masterStylesList = (db?.settings?.SETTINGS?.STYLE_NAME && Array.isArray(db.settings.SETTINGS.STYLE_NAME) && db.settings.SETTINGS.STYLE_NAME.length > 10)
    ? db.settings.SETTINGS.STYLE_NAME
    : ((db?.settings?.GLOBAL?.STYLE_NAME && Array.isArray(db.settings.GLOBAL.STYLE_NAME) && db.settings.GLOBAL.STYLE_NAME.length > 10) ? db.settings.GLOBAL.STYLE_NAME : STYLES);
  const isDummyStyles = !Array.isArray(finalSettings.STYLE_NAME) || finalSettings.STYLE_NAME.length === 0 || 
    (finalSettings.STYLE_NAME.length <= 2 && (finalSettings.STYLE_NAME[0] === 'STYLE A' || finalSettings.STYLE_NAME[0] === 'STYLE 1'));
  finalSettings.STYLE_NAME = isDummyStyles ? masterStylesList : finalSettings.STYLE_NAME;

  const resolvedItems = Array.isArray(finalSettings.ITEMS) && finalSettings.ITEMS.length > 0
    ? finalSettings.ITEMS
    : getMasterCommonItems(db);
  finalSettings.ITEMS = resolvedItems;

  const isDummyDefects = !Array.isArray(finalSettings.DEFECTS) || finalSettings.DEFECTS.length === 0 || 
    (finalSettings.DEFECTS.length <= 2 && (finalSettings.DEFECTS[0] === 'DEFECT 1' || finalSettings.DEFECTS[0] === 'DEFECT A'));
  finalSettings.DEFECTS = isDummyDefects ? DEFECTS : finalSettings.DEFECTS;

  finalSettings.COLOR = (Array.isArray(finalSettings.COLOR) && finalSettings.COLOR.length > 0 && finalSettings.COLOR[0] !== 'COLOR 1') ? finalSettings.COLOR : COLORS;
  finalSettings.SIZE = (Array.isArray(finalSettings.SIZE) && finalSettings.SIZE.length > 0) ? finalSettings.SIZE : SIZES;
  finalSettings.CUPSIZE = (Array.isArray(finalSettings.CUPSIZE) && finalSettings.CUPSIZE.length > 0) ? finalSettings.CUPSIZE : CUPSIZES;
  finalSettings.OPERATION = (Array.isArray(finalSettings.OPERATION) && finalSettings.OPERATION.length > 0 && finalSettings.OPERATION[0] !== 'OP 1') ? finalSettings.OPERATION : OPERATIONS;
  finalSettings.MACHINE = (Array.isArray(finalSettings.MACHINE) && finalSettings.MACHINE.length > 0 && finalSettings.MACHINE[0] !== 'M001') ? finalSettings.MACHINE : MACHINES;
  finalSettings.LINE = (Array.isArray(finalSettings.LINE) && finalSettings.LINE.length > 0) ? finalSettings.LINE : LINES;
  finalSettings.WORKERS = Array.isArray(finalSettings.WORKERS) && finalSettings.WORKERS.length > 0 ? finalSettings.WORKERS : ['WORKER 1', 'WORKER 2', 'WORKER 3', 'WORKER 4', 'WORKER 5'];
  return finalSettings;
}

const SERVER_USER_OVERRIDE_TTL_MS = 60000;
const pendingServerUserWrites = new Map<string, { restrictions: string[]; canDownload: boolean; updatedAt: number; inFlight: boolean }>();
let serverUserWriteChain: Promise<void> = Promise.resolve();

function normalizeRestrictionsList(raw: any): string[] {
  if (!raw) return [];
  let list: string[] = [];
  if (Array.isArray(raw)) {
    list = raw.flatMap((item: any) => String(item || '').split(/[,;|\s]+/)).map(s => s.trim().toUpperCase()).filter(Boolean);
  } else if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        list = parsed.flatMap((item: any) => String(item || '').split(/[,;|\s]+/)).map(s => s.trim().toUpperCase()).filter(Boolean);
      }
    } catch (e) {}
    if (list.length === 0) {
      list = raw.split(/[,;|\s]+/).map(s => s.trim().toUpperCase()).filter(Boolean);
    }
  }
  if (list.includes('B10')) {
    list = list.map(c => c === 'B10' ? 'B9' : c);
  }
  return Array.from(new Set(list));
}

function normalizeCanDownloadFlag(raw: any): boolean {
  if (raw === false) return false;
  if (typeof raw === 'string') {
    const clean = raw.trim().toLowerCase();
    if (clean === 'false' || clean === '0' || clean === 'no') return false;
  }
  return true;
}

function dedupeUsersByCode(users: any[]): any[] {
  if (!Array.isArray(users)) return [];
  const byCode = new Map<string, number>();
  const ordered: any[] = [];
  for (const u of users) {
    if (!u || typeof u !== 'object') continue;
    const code = String(u.userCode || u.username || '').trim().toUpperCase();
    if (!code) {
      ordered.push(u);
      continue;
    }
    const existingIdx = byCode.get(code);
    if (existingIdx === undefined) {
      byCode.set(code, ordered.length);
      ordered.push(u);
    } else {
      ordered[existingIdx] = u;
    }
  }
  return ordered;
}

const PRESERVED_EMPTY_IF_REMOTE_EMPTY = new Set(['reports_sop', 'endline_reports', 'aql_reports', 'material_reports']);

function reconcileRemoteWithLocal(key: string, localList: any[] = [], remoteList: any[] = [], db?: any): any[] {
  const remote = Array.isArray(remoteList) ? remoteList.filter((r: any) => r && typeof r === 'object' && r.id !== '__DELETED_SOP_IDS__') : [];
  const local = Array.isArray(localList) ? localList : [];
  const pendingIds = new Set<string>(
    db && db._pending_ids && Array.isArray(db._pending_ids[key]) ? db._pending_ids[key].map((id: any) => String(id)) : []
  );

  if (remote.length === 0 && PRESERVED_EMPTY_IF_REMOTE_EMPTY.has(key) && local.length > 0) {
    return local;
  }

  // Guard heavy Material collection against unexpectedly truncated remote responses
  if (key === 'material_reports' && local.length > 500 && remote.length > 0 && remote.length < local.length * 0.5) {
    return mergeServerRecords(local, remote);
  }

  const remoteKeys = new Set<string>();
  remote.forEach((r: any) => {
    const rk = String(r.id || r.workorderNumber || r.wo || '').trim();
    if (rk) {
      remoteKeys.add(rk);
      pendingIds.delete(rk);
    }
  });
  if (db && db._pending_ids && Array.isArray(db._pending_ids[key])) {
    db._pending_ids[key] = Array.from(pendingIds);
  }

  const extrasFromPending = local.filter((r: any) => {
    const lk = String(r?.id || r?.workorderNumber || r?.wo || '').trim();
    return lk && pendingIds.has(lk) && !remoteKeys.has(lk);
  });

  return [...extrasFromPending, ...remote];
}

function mergePendingServerUserWrites(users: any[]): any[] {
  if (!Array.isArray(users)) return [];
  const deduped = dedupeUsersByCode(users);
  const now = Date.now();
  return deduped.map((u: any) => {
    const cleanRestrictions = normalizeRestrictionsList(u?.restrictions);
    const cleanCanDownload = normalizeCanDownloadFlag(u?.canDownload);
    const code = String(u?.userCode || '').trim().toUpperCase();
    const pending = code ? pendingServerUserWrites.get(code) : undefined;
    if (pending) {
      const remoteKey = JSON.stringify([...cleanRestrictions].sort());
      const pendingKey = JSON.stringify([...normalizeRestrictionsList(pending.restrictions)].sort());
      const matches = remoteKey === pendingKey && cleanCanDownload === pending.canDownload;
      if (matches && !pending.inFlight) {
        pendingServerUserWrites.delete(code);
      } else if (pending.inFlight || (now - pending.updatedAt) < SERVER_USER_OVERRIDE_TTL_MS) {
        return {
          ...u,
          restrictions: normalizeRestrictionsList(pending.restrictions),
          canDownload: pending.canDownload
        };
      } else {
        pendingServerUserWrites.delete(code);
      }
    }
    return {
      ...u,
      restrictions: cleanRestrictions,
      canDownload: cleanCanDownload
    };
  });
}

function executeLocalAction(action: string, params: any[]): any {
  console.log(`[LOCAL DB FALLBACK] Executing ${action} locally.`);
  maybePullFromFirestore();
  const db = readLocalDb();
  
  switch (action) {
    case 'api_ping':
      return { 
        success: true, 
        status: "Connected (Local Fallback)", 
        timestamp: new Date().toISOString(),
        onlineCount: getOnlineUsersList().length,
        maintenance: db.maintenance || {
          enabled: false,
          message: 'System is currently undergoing scheduled maintenance. Please check back shortly.',
          setAt: '',
          setBy: ''
        }
      };

    case 'api_heartbeat': {
      const user = params[0];
      if (user) registerUserPresence(user);
      return {
        success: true,
        count: getOnlineUsersList().length,
        maintenance: db.maintenance || {
          enabled: false,
          message: 'System is currently undergoing scheduled maintenance. Please check back shortly.',
          setAt: '',
          setBy: ''
        }
      };
    }

    case 'api_getOnlineUsers': {
      const list = getOnlineUsersList();
      return { success: true, count: list.length, users: list };
    }

    case 'api_getMaintenanceStatus': {
      const maintenanceLogs = (db.admin_logs || []).filter((l: any) => l.module === 'SYSTEM' || String(l.action).includes('MAINTENANCE'));
      return {
        success: true,
        maintenance: db.maintenance || {
          enabled: false,
          message: 'System is currently undergoing scheduled maintenance. Please check back shortly.',
          setAt: '',
          setBy: ''
        },
        logs: maintenanceLogs
      };
    }

    case 'api_setMaintenanceStatus': {
      const param = params[0] || {};
      const enabled = typeof param === 'boolean' ? param : !!param.enabled;
      const message = (param.message && String(param.message).trim()) || db.maintenance?.message || 'System is currently undergoing scheduled maintenance. Please check back shortly.';
      const setBy = param.setBy || params[1] || 'ADMIN';
      const nowIso = new Date().toISOString();
      db.maintenance = {
        enabled,
        message,
        setAt: nowIso,
        setBy: String(setBy)
      };

      db.admin_logs = db.admin_logs || [];
      db.admin_logs.push({
        timestamp: nowIso,
        module: 'SYSTEM',
        action: 'MAINTENANCE_MODE',
        details: `Application turned ${enabled ? 'OFF (Maintenance Active)' : 'ON (System Live)'}: ${message}`,
        admin: String(setBy)
      });

      writeLocalDb(db);
      console.log(`[MAINTENANCE] Mode updated: enabled=${enabled}, by=${setBy}`);
      const maintenanceLogs = db.admin_logs.filter((l: any) => l.module === 'SYSTEM' || String(l.action).includes('MAINTENANCE'));
      return { 
        success: true, 
        maintenance: db.maintenance, 
        logs: maintenanceLogs 
      };
    }
      
    case 'api_getInitialData': {
      if (params[0]) registerUserPresence(params[0]);
      if (params[0]?.forceRefresh) {
        clearApiReadCache();
      }
      const zone = params[0]?.zone;
      const userCode = params[0]?.userCode;
      const allWOs = db.workorders || [];
      const userObj = (db.users || []).find((u: any) => 
        String(u.userCode || '').trim().toUpperCase() === String(userCode || '').trim().toUpperCase() ||
        String(u.username || '').trim().toUpperCase() === String(userCode || '').trim().toUpperCase()
      );
      const userSpecificSettings = (userCode && db.settings ? db.settings[userCode] : null) || userObj?.userSettings;
      const masterGlobal = db.settings?.['SETTINGS'] || db.settings?.['GLOBAL'] || {};
      const globalSettings = db.settings?.['GLOBAL'] || masterGlobal;

      // Start with global settings
      const rawSettings: any = { ...masterGlobal, ...globalSettings };

      // ITEMS and SUPPLIER are strictly COMMON across all users - always populate from master dataset
      const masterItems = getMasterCommonItems(db);
      const masterSuppliers = getMasterCommonSuppliers(db);
      rawSettings.ITEMS = masterItems;
      rawSettings.SUPPLIER = masterSuppliers;
      rawSettings.SUPPLIERS = masterSuppliers;

      // User-customizable categories: STYLE_NAME, SIZE, CUPSIZE, COLOR, LINE, MACHINE, OPERATION, DEFECTS
      const userRole = String(userObj?.role || params[0]?.role || '').toUpperCase();
      const CUSTOMIZABLE_KEYS = ['STYLE_NAME', 'SIZE', 'CUPSIZE', 'COLOR', 'LINE', 'MACHINE', 'OPERATION', 'DEFECTS'];
      
      if (userObj && userRole !== 'ADMIN') {
        CUSTOMIZABLE_KEYS.forEach(cat => {
          const val = userSpecificSettings ? userSpecificSettings[cat] : undefined;
          if (Array.isArray(val)) {
            rawSettings[cat] = val.map((s: any) => String(s || '').trim()).filter(Boolean);
          } else if (typeof val === 'string' && val.trim()) {
            rawSettings[cat] = val.split(/[\n,]+/).map((s: string) => s.trim()).filter(Boolean);
          } else {
            // If not given options in dropbox for this user, show empty
            rawSettings[cat] = [];
          }
        });
        rawSettings.__isUserSettings = true;
      } else {
        CUSTOMIZABLE_KEYS.forEach(cat => {
          const val = userSpecificSettings ? userSpecificSettings[cat] : undefined;
          if (Array.isArray(val) && val.length > 0) {
            rawSettings[cat] = val.map((s: any) => String(s || '').trim()).filter(Boolean);
          } else if (typeof val === 'string' && val.trim()) {
            rawSettings[cat] = val.split(/[\n,]+/).map((s: string) => s.trim()).filter(Boolean);
          }
        });
      }
      const settings = getDynamicSettingsForServer(rawSettings, db);

      // If user was created with a specific zone, lock ZONE and UNIT dropdowns to ONLY that zone and units under it!
      const userZone = String(userObj?.zone || userObj?.location || zone || '').trim().toUpperCase();
      if (userObj && userRole !== 'ADMIN' && userZone && userZone !== 'ALL' && userZone !== 'SYSTEM' && userZone !== 'COMMON') {
        settings.ZONE = [userZone];
        settings.ZONES = [userZone];
        const zoneRows = db.zone || [];
        const zoneUnits = Array.from(new Set(
          zoneRows
            .filter((z: any) => String(z.zone || '').trim().toUpperCase() === userZone && String(z.unit || '').trim())
            .map((z: any) => String(z.unit || '').trim().toUpperCase())
        ));
        if (zoneUnits.length > 0) {
          settings.UNIT = zoneUnits;
          settings.UNITS = zoneUnits;
        }
        const zoneWorkers = Array.from(new Set(
          zoneRows
            .filter((z: any) => String(z.zone || '').trim().toUpperCase() === userZone && String(z.worker || '').trim())
            .map((z: any) => String(z.worker || '').trim())
        ));
        if (zoneWorkers.length > 0) {
          settings.WORKERS = zoneWorkers;
        }
      }

      return {
        users: mergePendingServerUserWrites(db.users || []),
        workorders: allWOs,
        settings: settings,
        zone: db.zone || [],
        serverTime: new Date().toISOString(),
        maintenance: db.maintenance || {
          enabled: false,
          message: 'System is currently undergoing scheduled maintenance. Please check back shortly.',
          setAt: '',
          setBy: ''
        },
        onlineCount: getOnlineUsersList().length,
        success: true
      };
    }
    case 'api_getUsers':
      return mergePendingServerUserWrites(db.users || []);
      
    case 'api_saveUser': {
      const user = params[0] || {};
      const remappedRestrictions = normalizeRestrictionsList(user.restrictions);
      const canDownloadFlag = normalizeCanDownloadFlag(user.canDownload);
      const targetCode = String(user.userCode || '').trim().toUpperCase();
      const structuredUser = {
        userCode: user.userCode,
        username: user.username,
        password: user.password,
        role: user.role,
        zone: user.zone || user.location || '',
        location: user.location || '',
        restrictions: remappedRestrictions,
        canDownload: canDownloadFlag
      };
      
      db.users = db.users || [];
      // Prevent duplicates
      db.users = db.users.filter((u: any) => String(u.userCode || '').trim().toUpperCase() !== targetCode);
      db.users.push(structuredUser);
      if (targetCode) {
        pendingServerUserWrites.set(targetCode, {
          restrictions: remappedRestrictions,
          canDownload: canDownloadFlag,
          updatedAt: Date.now(),
          inFlight: true
        });
      }
      writeLocalDb(db);
      return { success: true };
    }
    
    case 'api_updateUser': {
      const user = params[0] || {};
      db.users = db.users || [];
      const curCode = String(user.userCode || '').trim().toUpperCase();
      const oldCode = String(user.oldUserCode || '').trim().toUpperCase();
      const idx = db.users.findIndex((u: any) => {
        const c = String(u.userCode || '').trim().toUpperCase();
        return (curCode && c === curCode) || (oldCode && c === oldCode);
      });
      if (idx !== -1) {
        const remappedRestrictions = user.restrictions !== undefined
          ? normalizeRestrictionsList(user.restrictions)
          : normalizeRestrictionsList(db.users[idx].restrictions);
        const canDownloadFlag = user.canDownload !== undefined
          ? normalizeCanDownloadFlag(user.canDownload)
          : normalizeCanDownloadFlag(db.users[idx].canDownload);

        db.users[idx] = { 
          ...db.users[idx], 
          ...user,
          zone: user.zone !== undefined ? user.zone : (db.users[idx].zone || user.location || ''),
          restrictions: remappedRestrictions,
          canDownload: canDownloadFlag
        };
        const recordCode = String(db.users[idx].userCode || curCode).trim().toUpperCase();
        if (recordCode) {
          pendingServerUserWrites.set(recordCode, {
            restrictions: remappedRestrictions,
            canDownload: canDownloadFlag,
            updatedAt: Date.now(),
            inFlight: true
          });
        }
        writeLocalDb(db);
      }
      return { success: true };
    }
    
    case 'api_deleteUser': {
      const userCode = params[0];
      db.users = db.users || [];
      db.users = db.users.filter((u: any) => u.userCode !== userCode);
      writeLocalDb(db);
      return { success: true };
    }
    
    case 'api_getWorkorders': {
      const arg = params[0];
      const zone = (typeof arg === 'string' ? arg : arg?.zone);
      let workorders = db.workorders || [];
      if (zone && zone !== 'ALL' && zone !== 'WORKORDER' && zone !== 'COMMON' && zone !== 'SYSTEM') {
        const zoneRows = db.zone || [];
        workorders = workorders.filter((w: any) => isRecordMatchingZone(w, String(zone).toUpperCase().trim(), zoneRows));
      }
      return workorders;
    }
    
    case 'api_saveWorkorder': {
      const wo = params[0];
      wo.id = wo.id || 'wo-' + Math.random().toString(36).substr(2, 9);
      if (wo.workorderNumber && !wo.wo) wo.wo = wo.workorderNumber;
      if (wo.wo && !wo.workorderNumber) wo.workorderNumber = wo.wo;
      if (!wo.status) wo.status = 'PRECUTTING';
      db.workorders = db.workorders || [];
      db.workorders.unshift(wo);
      writeLocalDb(db);
      return { success: true };
    }
    
    case 'api_updateWorkorder': {
      const wo = params[0];
      if (wo.workorderNumber && !wo.wo) wo.wo = wo.workorderNumber;
      if (wo.wo && !wo.workorderNumber) wo.workorderNumber = wo.wo;
      db.workorders = db.workorders || [];
      const idx = db.workorders.findIndex((w: any) => 
        (wo.id && String(w.id) === String(wo.id)) || 
        (wo.workorderNumber && String(w.workorderNumber) === String(wo.workorderNumber)) ||
        (wo.wo && (String(w.wo) === String(wo.wo) || String(w.workorderNumber) === String(wo.wo)))
      );
      if (idx !== -1) {
        db.workorders[idx] = { ...db.workorders[idx], ...wo };
        writeLocalDb(db);
      }
      return { success: true };
    }
    
    case 'api_deleteWorkorder': {
      const id = params[0];
      db.workorders = db.workorders || [];
      db.workorders = db.workorders.filter((w: any) => String(w.id) !== String(id));
      writeLocalDb(db);
      return { success: true };
    }
    
    case 'api_getUserSettings':
    case 'api_getSettings': {
      let target = params[0] || 'GLOBAL';
      if (typeof target === 'object' && target !== null) {
        target = target.userCode || target.target || target.sheetName || 'GLOBAL';
      }
      const targetClean = String(target).trim().toUpperCase();
      db.settings = db.settings || {};
      const masterGlobal = db.settings['SETTINGS'] || db.settings['GLOBAL'] || {};
      const globalSettings = db.settings['GLOBAL'] || masterGlobal;

      // Master common items & suppliers - all users connect to the same dedicated master list
      const masterItems = getMasterCommonItems(db);
      const masterSuppliers = getMasterCommonSuppliers(db);

      if (targetClean === 'GLOBAL' || targetClean === 'SETTINGS') {
        const fullGlobal = getDynamicSettingsForServer({ ...masterGlobal, ...globalSettings, ITEMS: masterItems, SUPPLIER: masterSuppliers, SUPPLIERS: masterSuppliers }, db);
        return { success: true, settings: fullGlobal, ...fullGlobal };
      }

      const userObj = (db.users || []).find((u: any) => 
        String(u.userCode || '').trim().toUpperCase() === targetClean ||
        String(u.username || '').trim().toUpperCase() === targetClean
      );
      const userSettings = (db.settings ? db.settings[target] : null) || userObj?.userSettings || {};

      const CUSTOMIZABLE_KEYS = ['STYLE_NAME', 'SIZE', 'CUPSIZE', 'COLOR', 'LINE', 'MACHINE', 'OPERATION', 'DEFECTS'];
      const userResult: any = {
        ITEMS: masterItems,
        SUPPLIER: masterSuppliers,
        SUPPLIERS: masterSuppliers
      };

      CUSTOMIZABLE_KEYS.forEach(key => {
        const val = userSettings[key];
        if (Array.isArray(val)) {
          userResult[key] = val.map((s: any) => String(s || '').trim()).filter(Boolean);
        } else if (typeof val === 'string' && val.trim()) {
          userResult[key] = val.split(/[\n,]+/).map((s: string) => s.trim()).filter(Boolean);
        } else {
          // If not configured for this user, show EMPTY list
          userResult[key] = [];
        }
      });

      // Apply dynamic zone and unit restrictions
      const zoneRows = db.zone || [];
      const dynamicZones = Array.from(new Set(zoneRows.map((z: any) => String(z.zone || '').trim().toUpperCase()).filter(Boolean)));
      userResult.ZONE = dynamicZones.length > 0 ? dynamicZones : (masterGlobal.ZONE || ZONES);
      userResult.UNIT = Array.from(new Set(zoneRows.map((z: any) => String(z.unit || '').trim().toUpperCase()).filter(Boolean)));
      userResult.WORKERS = Array.from(new Set(zoneRows.map((z: any) => String(z.worker || '').trim()).filter(Boolean)));

      if (userObj && userObj.role !== 'ADMIN') {
        const uZone = String(userObj.zone || userObj.location || '').trim().toUpperCase();
        if (uZone && uZone !== 'ALL' && uZone !== 'SYSTEM' && uZone !== 'COMMON') {
          userResult.ZONE = [uZone];
          userResult.ZONES = [uZone];
          const zoneUnits = Array.from(new Set(
            zoneRows
              .filter((z: any) => String(z.zone || '').trim().toUpperCase() === uZone && String(z.unit || '').trim())
              .map((z: any) => String(z.unit || '').trim().toUpperCase())
          ));
          if (zoneUnits.length > 0) {
            userResult.UNIT = zoneUnits;
            userResult.UNITS = zoneUnits;
          }
          const zoneWorkers = Array.from(new Set(
            zoneRows
              .filter((z: any) => String(z.zone || '').trim().toUpperCase() === uZone && String(z.worker || '').trim())
              .map((z: any) => String(z.worker || '').trim())
          ));
          if (zoneWorkers.length > 0) {
            userResult.WORKERS = zoneWorkers;
          }
        }
      }

      return { success: true, settings: userResult, ...userResult };
    }
    
    case 'api_saveUserSettings':
    case 'api_saveSettings': {
      let target = params[0] || 'GLOBAL';
      let payloadSettings: any = params[1] || {};
      if (typeof target === 'object' && target !== null) {
        payloadSettings = target.settings || target.userSettings || payloadSettings;
        target = target.target || target.sheetName || target.userCode || 'GLOBAL';
      }
      const targetClean = String(target).trim().toUpperCase();
      db.settings = db.settings || {};

      if (targetClean === 'ITEMS' || targetClean === 'ITEM') {
        const newItems = Array.isArray(payloadSettings) ? payloadSettings : (payloadSettings.ITEMS || payloadSettings);
        const cleanItems = Array.isArray(newItems) ? newItems.map((s: any) => String(s || '').trim()).filter(Boolean) : [];
        db.settings.ITEMS = cleanItems;
        db.settings.SETTINGS = db.settings.SETTINGS || {};
        db.settings.GLOBAL = db.settings.GLOBAL || {};
        db.settings.SETTINGS.ITEMS = cleanItems;
        db.settings.GLOBAL.ITEMS = cleanItems;
      } else if (targetClean === 'SUPPLIER' || targetClean === 'SUPPLIERS') {
        const newSuppliers = Array.isArray(payloadSettings) ? payloadSettings : (payloadSettings.SUPPLIER || payloadSettings.SUPPLIERS || payloadSettings);
        const cleanSuppliers = Array.isArray(newSuppliers) ? newSuppliers.map((s: any) => String(s || '').trim()).filter(Boolean) : [];
        db.settings.SUPPLIERS = cleanSuppliers;
        db.settings.SUPPLIER = cleanSuppliers;
        db.settings.SETTINGS = db.settings.SETTINGS || {};
        db.settings.GLOBAL = db.settings.GLOBAL || {};
        db.settings.SETTINGS.SUPPLIERS = cleanSuppliers;
        db.settings.SETTINGS.SUPPLIER = cleanSuppliers;
        db.settings.GLOBAL.SUPPLIERS = cleanSuppliers;
        db.settings.GLOBAL.SUPPLIER = cleanSuppliers;
      } else if (targetClean === 'GLOBAL' || targetClean === 'SETTINGS') {
        const currentGlobal = db.settings.GLOBAL || db.settings.SETTINGS || {};
        const updated = { ...currentGlobal, ...payloadSettings };
        if (payloadSettings.ITEMS && Array.isArray(payloadSettings.ITEMS)) {
          const cleanItems = payloadSettings.ITEMS.map((s: any) => String(s || '').trim()).filter(Boolean);
          updated.ITEMS = cleanItems;
          db.settings.ITEMS = cleanItems;
        }
        if (payloadSettings.SUPPLIERS && Array.isArray(payloadSettings.SUPPLIERS)) {
          const cleanSuppliers = payloadSettings.SUPPLIERS.map((s: any) => String(s || '').trim()).filter(Boolean);
          updated.SUPPLIERS = cleanSuppliers;
          updated.SUPPLIER = cleanSuppliers;
          db.settings.SUPPLIERS = cleanSuppliers;
          db.settings.SUPPLIER = cleanSuppliers;
        } else if (payloadSettings.SUPPLIER && Array.isArray(payloadSettings.SUPPLIER)) {
          const cleanSuppliers = payloadSettings.SUPPLIER.map((s: any) => String(s || '').trim()).filter(Boolean);
          updated.SUPPLIERS = cleanSuppliers;
          updated.SUPPLIER = cleanSuppliers;
          db.settings.SUPPLIERS = cleanSuppliers;
          db.settings.SUPPLIER = cleanSuppliers;
        }
        db.settings.GLOBAL = updated;
        db.settings.SETTINGS = updated;
      } else {
        const CUSTOMIZABLE = ['STYLE_NAME', 'SIZE', 'CUPSIZE', 'COLOR', 'LINE', 'MACHINE', 'OPERATION', 'DEFECTS'];
        const userCustom: any = db.settings[target] || {};
        CUSTOMIZABLE.forEach(key => {
          if (payloadSettings[key] !== undefined) {
            userCustom[key] = payloadSettings[key];
          }
        });
        delete userCustom.ITEMS;
        delete userCustom.ITEM;
        delete userCustom.SUPPLIER;
        delete userCustom.SUPPLIERS;
        delete userCustom.ZONE;
        delete userCustom.UNIT;
        delete userCustom.WORKERS;
        db.settings[target] = userCustom;

        const uIdx = (db.users || []).findIndex((u: any) => 
          String(u.userCode || '').trim().toUpperCase() === targetClean ||
          String(u.username || '').trim().toUpperCase() === targetClean
        );
        if (uIdx !== -1) {
          db.users[uIdx].userSettings = userCustom;
        }
      }

      writeLocalDb(db);
      clearApiReadCache();
      return { success: true };
    }
    
    case 'api_getAdminLogs':
      return db.admin_logs || [];

    case 'api_getZoneMappings':
    case 'api_getZoneMapping':
      return Array.isArray(db.zone) ? db.zone : [];

    case 'api_saveZoneMapping':
    case 'api_saveZoneMappings': {
      db.zone = db.zone || [];
      const record = params[0];
      record.id = record.id || 'zmap-' + Math.random().toString(36).substr(2, 9);
      record.timestamp = record.timestamp || new Date().toISOString();
      db.zone.push(record);

      const cleanNewZone = String(record.zone || '').trim().toUpperCase();
      if (cleanNewZone && db.settings) {
        Object.keys(db.settings).forEach((userKey: string) => {
          const uSet = db.settings[userKey];
          if (uSet) {
            ['ZONE', 'ZONES'].forEach((zKey: string) => {
              if (Array.isArray(uSet[zKey])) {
                if (!uSet[zKey].includes(cleanNewZone)) {
                  uSet[zKey].push(cleanNewZone);
                }
              } else if (typeof uSet[zKey] === 'string') {
                const parts = uSet[zKey].split('\n').map((s: string) => s.trim()).filter(Boolean);
                if (!parts.includes(cleanNewZone)) {
                  parts.push(cleanNewZone);
                  uSet[zKey] = parts.join('\n');
                }
              }
            });
          }
        });
      }

      writeLocalDb(db);
      return { success: true, record };
    }

    case 'api_deleteZoneMapping':
    case 'api_deleteZoneMappings': {
      const param = params[0];
      let targetIdStr = "";
      let targetZone = "";
      let targetUnit = "";
      let targetWorker = "";

      if (param && typeof param === 'object') {
        targetIdStr = String(param.id || '').trim();
        targetZone = String(param.zone || '').trim().toUpperCase();
        targetUnit = String(param.unit || '').trim().toUpperCase();
        targetWorker = String(param.worker || '').trim().toUpperCase();
      } else {
        targetIdStr = String(param || '').trim();
      }

      db.zone = db.zone || [];

      if (targetWorker && targetUnit) {
        db.zone = db.zone.filter((z: any) => {
          const rWorker = String(z.worker || '').trim().toUpperCase();
          const rUnit = String(z.unit || '').trim().toUpperCase();
          const rZone = String(z.zone || '').trim().toUpperCase();
          if (targetIdStr && String(z.id || '').trim() === targetIdStr) {
            return false;
          }
          if (rWorker === targetWorker && rUnit === targetUnit && (!targetZone || rZone === targetZone)) {
            return false;
          }
          return true;
        });
      } else if (targetUnit && !targetWorker) {
        db.zone = db.zone.filter((z: any) => {
          const rUnit = String(z.unit || '').trim().toUpperCase();
          const rZone = String(z.zone || '').trim().toUpperCase();
          if (targetIdStr && String(z.id || '').trim() === targetIdStr) {
            return false;
          }
          if (rUnit === targetUnit && (!targetZone || rZone === targetZone)) {
            return false;
          }
          return true;
        });
      } else if (targetZone && !targetUnit && !targetWorker) {
        db.zone = db.zone.filter((z: any) => {
          const rZone = String(z.zone || '').trim().toUpperCase();
          if (targetIdStr && String(z.id || '').trim() === targetIdStr) {
            return false;
          }
          if (rZone === targetZone) {
            return false;
          }
          return true;
        });
        if (db.settings) {
          Object.keys(db.settings).forEach((userKey: string) => {
            const uSet = db.settings[userKey];
            if (uSet) {
              ['ZONE', 'ZONES'].forEach((zKey: string) => {
                if (Array.isArray(uSet[zKey])) {
                  uSet[zKey] = uSet[zKey].filter((z: string) => String(z).trim().toUpperCase() !== targetZone);
                } else if (typeof uSet[zKey] === 'string') {
                  uSet[zKey] = uSet[zKey].split('\n').filter((z: string) => String(z).trim().toUpperCase() !== targetZone).join('\n');
                }
              });
            }
          });
        }
      } else if (targetIdStr) {
        db.zone = db.zone.filter((z: any) => String(z.id || '').trim() !== targetIdStr);
      }

      writeLocalDb(db);
      return { success: true };
    }
      
    case 'api_logAdminActivity': {
      const details = params[0];
      db.admin_logs = db.admin_logs || [];
      db.admin_logs.push({
        timestamp: new Date().toISOString(),
        module: details.module || 'SYSTEM',
        action: details.action || 'ACTIVITY',
        details: details.details || '',
        admin: details.admin || 'SYSTEM'
      });
      writeLocalDb(db);
      return { success: true };
    }
    
    case 'api_saveMATERIALREPORT':
    case 'api_saveMaterialReport': {
      db.material_reports = db.material_reports || [];
      const report = params[0];
      report.id = report.id || 'mat-' + Math.random().toString(36).substr(2, 9);
      if (!report.timestamp) report.timestamp = new Date().toISOString();
      db.material_reports.unshift(report);
      writeLocalDb(db);
      return { success: true };
    }
    
    case 'api_saveCUTTINGQUALITY':
    case 'api_saveCuttingReport': {
      db.cutting_reports = db.cutting_reports || [];
      const report = params[0];
      report.id = report.id || 'cut-' + Math.random().toString(36).substr(2, 9);
      if (!report.timestamp) report.timestamp = new Date().toISOString();

      // Resolve workorder ID if needed
      db.workorders = db.workorders || [];
      const woTarget = report.workorderNumber || report.wo;
      const matchedWO = db.workorders.find((w: any) => String(w.id) === String(woTarget) || String(w.workorderNumber) === String(woTarget));
      if (matchedWO) {
        report.wo = matchedWO.workorderNumber;
        report.workorderNumber = matchedWO.workorderNumber;
      }
      db.cutting_reports.unshift(report);
      
      // Update WO status
      if (matchedWO) {
        let nextStatus = 'INLINE_AND_ENDLINE';
        if (report.submodule === 'PRECUTTING') {
          nextStatus = (report.passAndHold === true || report.passAndHold === 'true') ? 'PRECUTTING_PASS_AND_HOLD' : 'CUTTING';
        } else {
          nextStatus = (report.passAndHold === true || report.passAndHold === 'true') ? 'CUTTING_PASS_AND_HOLD' : 'INLINE_AND_ENDLINE';
        }
        matchedWO.status = nextStatus;
      }
      writeLocalDb(db);
      return { success: true };
    }
    
    case 'api_saveSEWINGDEFECT':
    case 'api_saveInlineReport': {
      db.sewing_reports = db.sewing_reports || [];
      const report = params[0];
      report.id = report.id || 'sew-' + Math.random().toString(36).substr(2, 9);
      if (!report.timestamp) report.timestamp = new Date().toISOString();
      db.sewing_reports.unshift(report);
      
      // Update WO status
      if (report.moveToEndline && report.wo) {
        db.workorders = db.workorders || [];
        const woIdx = db.workorders.findIndex((w: any) => String(w.workorderNumber) === String(report.wo));
        if (woIdx !== -1) db.workorders[woIdx].status = 'ENDLINE';
      }
      writeLocalDb(db);
      return { success: true };
    }

    case 'api_save8ROUNDSYSTEM': {
      db.sewing_reports = db.sewing_reports || [];
      const report = params[0];
      
      const duplicateIdx = db.sewing_reports.findIndex((r: any) => {
        const rWorker = String(r.worker || r.operator || '').trim().toUpperCase();
        const sWorker = String(report.worker || '').trim().toUpperCase();
        
        const rRoundIdx = Number(r.roundIndex || 0);
        const sRoundIdx = Number(report.roundIndex || 0);
        
        const rRound = String(r.round || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
        const sRound = String(report.round || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
        
        const normalizeDateSimple = (dVal: any) => {
          if (!dVal) return '';
          let s = String(dVal).trim();
          if (s.includes('T')) {
            try {
              const d = new Date(s);
              if (!isNaN(d.getTime())) {
                const istTime = new Date(d.getTime() + (5.5 * 60 * 60 * 1000));
                const year = istTime.getUTCFullYear();
                const month = String(istTime.getUTCMonth() + 1).padStart(2, '0');
                const day = String(istTime.getUTCDate()).padStart(2, '0');
                return `${year}-${month}-${day}`;
              }
            } catch (e) {}
          }
          const datePartOnly = s.split(/[ T]/)[0].replace(/[\/.]/g, '-');
          const p = datePartOnly.split('-');
          if (p.length === 3) {
            const p0 = p[0].padStart(2, '0');
            const p1 = p[1].padStart(2, '0');
            if (p[2].length === 4) {
              return `${p[2]}-${p1}-${p0}`;
            }
            if (p[0].length === 4) {
              return `${p[0]}-${p1}-${p[2].padStart(2, '0')}`;
            }
          }
          return datePartOnly;
        };

        const rDateNorm = normalizeDateSimple(r.checkingDate || r.date || r.timestamp || r.createdAt || r.createdAt);
        const sDateNorm = normalizeDateSimple(report.checkingDate || report.date || report.timestamp || report.createdAt || report.createdAt);

        const rParts = rDateNorm.split('-');
        const sParts = sDateNorm.split('-');
        let dateMatches = rDateNorm === sDateNorm;
        if (!dateMatches && rParts.length === 3 && sParts.length === 3 && rParts[0] === sParts[0]) {
          const rm = rParts[1], rd = rParts[2];
          const sm = sParts[1], sd = sParts[2];
          if ((rm === sm && rd === sd) || (rm === sd && rd === sm)) {
            dateMatches = true;
          }
        }

        const rZone = String(r.zone || r.location || '').trim().toUpperCase();
        const sZone = String(report.zone || '').trim().toUpperCase();

        const roundMatches = (rRoundIdx === sRoundIdx) || (rRound === sRound && rRound !== '');

        return rWorker === sWorker && roundMatches && dateMatches && (rZone === sZone || sZone === '' || rZone === '') && rWorker !== '';
      });
      
      if (duplicateIdx !== -1) {
        return { 
          success: false, 
          error: `A quality check has already been logged for worker "${report.worker}" in Round ${report.round} on this date. Re-submission is blocked.`
        };
      }

      report.id = report.id || 'sew-' + Math.random().toString(36).substr(2, 9);
      if (!report.timestamp) report.timestamp = new Date().toISOString();
      db.sewing_reports.unshift(report);
      writeLocalDb(db);
      return { success: true };
    }

    case 'api_update8ROUNDSYSTEM': {
      db.sewing_reports = db.sewing_reports || [];
      const report = params[0];
      const idx = db.sewing_reports.findIndex((r: any) => String(r.id) === String(report.id));
      if (idx !== -1) {
        db.sewing_reports[idx] = { ...db.sewing_reports[idx], ...report };
        writeLocalDb(db);
        return { success: true };
      }
      return { success: false, error: 'Record not found' };
    }
    
    case 'api_saveENDLINEQUALITY':
    case 'api_saveEndlineReport': {
      db.endline_reports = db.endline_reports || [];
      const report = params[0] || {};
      report.id = report.id || 'end-' + Math.random().toString(36).substr(2, 9);
      if (!report.timestamp) report.timestamp = new Date().toISOString();

      const woIdentifier = String(report.wo || report.workorderNumber || '').trim();
      db.workorders = db.workorders || [];
      const matchedWO = db.workorders.find((w: any) => 
        String(w.workorderNumber || '').trim().toUpperCase() === woIdentifier.toUpperCase() ||
        String(w.id || '').trim().toUpperCase() === woIdentifier.toUpperCase()
      );

      const targetQty = Number(matchedWO?.quantity || matchedWO?.orderQty || report.totalQty || 0);
      if (targetQty > 0) {
        // Calculate cumulative passed pieces already logged for this workorder
        const existingPassed = db.endline_reports
          .filter((r: any) => {
            const rWo = String(r.wo || r.workorderNumber || '').trim().toUpperCase();
            return rWo === woIdentifier.toUpperCase() && String(r.id) !== String(report.id);
          })
          .reduce((sum: number, r: any) => sum + (Number(r.passQty) || 0), 0);

        const remaining = Math.max(0, targetQty - existingPassed);
        const attemptedPass = Number(report.passQty) || 0;
        
        // Strict Cap: Can NEVER pass more than the remaining workorder quantity (eliminates 140 pcs bug)
        if (attemptedPass > remaining) {
          report.passQty = String(remaining);
          if (Number(report.checkedQty) > 0 && Number(report.checkedQty) >= attemptedPass) {
            report.checkedQty = String(remaining);
          }
        }

        const newTotalPassed = existingPassed + (Number(report.passQty) || 0);
        report.totalQty = String(targetQty);
        report.openQty = String(Math.max(0, targetQty - newTotalPassed));

        // When all pieces have passed, automatically move workorder to AQL
        if (newTotalPassed >= targetQty) {
          report.moveToAQL = true;
          if (matchedWO && matchedWO.status !== 'FINAL' && matchedWO.status !== 'COMPLETED') {
            matchedWO.status = 'AQL';
          }
        }
      }

      // Check if report already exists, update or unshift
      const existingIdx = db.endline_reports.findIndex((r: any) => String(r.id) === String(report.id));
      if (existingIdx !== -1) {
        db.endline_reports[existingIdx] = { ...db.endline_reports[existingIdx], ...report };
      } else {
        db.endline_reports.unshift(report);
      }
      
      // Update WO status explicitly if moveToAQL is set
      if (report.moveToAQL && woIdentifier) {
        const woIdx = db.workorders.findIndex((w: any) => 
          String(w.workorderNumber || '').trim().toUpperCase() === woIdentifier.toUpperCase() ||
          String(w.id || '').trim().toUpperCase() === woIdentifier.toUpperCase()
        );
        if (woIdx !== -1 && db.workorders[woIdx].status !== 'FINAL' && db.workorders[woIdx].status !== 'COMPLETED') {
          db.workorders[woIdx].status = 'AQL';
        }
      }

      writeLocalDb(db);
      return { success: true, id: report.id };
    }
    
    case 'api_saveAQLREPORT': {
      db.aql_reports = db.aql_reports || [];
      const report = params[0];
      report.id = report.id || 'aql-' + Math.random().toString(36).substr(2, 9);
      if (!report.timestamp) report.timestamp = new Date().toISOString();

      db.workorders = db.workorders || [];
      const woTarget = report.workorderNumber || report.wo;
      const matchedWO = db.workorders.find((w: any) => String(w.id) === String(woTarget) || String(w.workorderNumber) === String(woTarget));
      if (matchedWO) {
        report.wo = matchedWO.workorderNumber;
        report.workorderNumber = matchedWO.workorderNumber;
      }
      db.aql_reports.unshift(report);
      
      // Update WO status
      if (matchedWO && (report.moveToFinal || report.auditStatus === 'PASS')) {
        matchedWO.status = (report.passAndHold === true || report.passAndHold === 'true') ? 'AQL_PASS_AND_HOLD' : 'FINAL';
      }
      writeLocalDb(db);
      return { success: true };
    }
    
    case 'api_saveFINALAUDIT': {
      db.final_reports = db.final_reports || [];
      const report = params[0];
      report.id = report.id || 'fin-' + Math.random().toString(36).substr(2, 9);
      if (!report.timestamp) report.timestamp = new Date().toISOString();

      db.workorders = db.workorders || [];
      const woTarget = report.workorderNumber || report.wo;
      const matchedWO = db.workorders.find((w: any) => String(w.id) === String(woTarget) || String(w.workorderNumber) === String(woTarget));
      if (matchedWO) {
        report.wo = matchedWO.workorderNumber;
        report.workorderNumber = matchedWO.workorderNumber;
      }
      db.final_reports.unshift(report);
      
      // Update WO status
      if (matchedWO) {
        matchedWO.status = report.moveToComplete ? 'COMPLETED' : ((report.passAndHold === true || report.passAndHold === 'true') ? 'FINAL_PASS_AND_HOLD' : 'COMPLETED');
      }
      writeLocalDb(db);
      return { success: true };
    }
    
    case 'api_saveREWORK':
    case 'api_saveReworkReport': {
      db.rework_reports = db.rework_reports || [];
      const report = params[0];
      report.id = report.id || 'rew-' + Math.random().toString(36).substr(2, 9);
      if (!report.timestamp) report.timestamp = new Date().toISOString();
      db.rework_reports.unshift(report);
      writeLocalDb(db);
      return { success: true };
    }
    
    case 'aggregateZonedData': {
      const moduleName = params[0] || 'CUTTING';
      const zoneArg = params[1] || (typeof params[0] === 'object' ? params[0]?.zone : undefined);
      let key = 'cutting_reports';
      const mUpper = String(moduleName).toUpperCase();
      if (mUpper.includes('MATERIAL')) key = 'material_reports';
      else if (mUpper.includes('INLINE') || mUpper.includes('8ROUND')) key = 'sewing_reports';
      else if (mUpper.includes('ENDLINE')) key = 'endline_reports';
      else if (mUpper.includes('AQL')) key = 'aql_reports';
      else if (mUpper.includes('FINAL')) key = 'final_reports';

      let data = db[key] || [];
      if (zoneArg && zoneArg !== 'ALL') {
        const zTarget = String(zoneArg).trim().toUpperCase();
        data = data.filter((r: any) => {
          const rZone = String(r.zone || r.location || '').trim().toUpperCase();
          const rUnit = String(r.unit || '').trim().toUpperCase();
          if (rZone === zTarget || rUnit === zTarget) return true;
          const clean = (s: string) => s.replace(/^(ZONE|UNIT|MODULE|ZMAP)[-\s]*/i, '').replace(/[^A-Z0-9]/g, '');
          const cTarget = clean(zTarget);
          if (cTarget && (clean(rZone) === cTarget || clean(rUnit) === cTarget)) return true;
          return rZone.includes(zTarget) || zTarget.includes(rZone);
        });
      }
      return data;
    }

    case 'api_getMaterialData': {
      const zoneArg = typeof params[0] === 'string' ? params[0] : params[0]?.zone;
      let data = db.material_reports || [];
      const zClean = String(zoneArg || '').trim().toUpperCase();
      if (zClean && zClean !== 'ALL' && zClean !== 'COMMON' && zClean !== 'SYSTEM' && zClean !== 'WORKORDER' && zClean !== 'SELECT...') {
        const zoneRows = db.zone || [];
        data = data.filter((r: any) => isRecordMatchingZone(r, zClean, zoneRows, db.workorders || []));
      }
      return data;
    }
    
    case 'api_getCuttingData': {
      const zoneArg = typeof params[0] === 'string' ? params[0] : params[0]?.zone;
      let data = db.cutting_reports || [];
      const zClean = String(zoneArg || '').trim().toUpperCase();
      if (zClean && zClean !== 'ALL' && zClean !== 'COMMON' && zClean !== 'SYSTEM' && zClean !== 'WORKORDER' && zClean !== 'SELECT...') {
        const zoneRows = db.zone || [];
        data = data.filter((r: any) => isRecordMatchingZone(r, zClean, zoneRows, db.workorders || []));
      }
      return data;
    }
    
    case 'api_getInlineData': {
      const zoneArg = typeof params[0] === 'string' ? params[0] : params[0]?.zone;
      let data = db.sewing_reports || [];
      const zClean = String(zoneArg || '').trim().toUpperCase();
      if (zClean && zClean !== 'ALL' && zClean !== 'COMMON' && zClean !== 'SYSTEM' && zClean !== 'WORKORDER' && zClean !== 'SELECT...') {
        const zoneRows = db.zone || [];
        data = data.filter((r: any) => isRecordMatchingZone(r, zClean, zoneRows, db.workorders || []));
      }
      return data;
    }
    
    case 'api_get8ROUNDSYSTEMData': {
      const zoneArg = typeof params[0] === 'string' ? params[0] : params[0]?.zone;
      let data = db.sewing_reports || [];
      const zClean = String(zoneArg || '').trim().toUpperCase();
      if (zClean && zClean !== 'ALL' && zClean !== 'COMMON' && zClean !== 'SYSTEM' && zClean !== 'WORKORDER' && zClean !== 'SELECT...') {
        const zoneRows = db.zone || [];
        data = data.filter((r: any) => isRecordMatchingZone(r, zClean, zoneRows, db.workorders || []));
      }
      return data;
    }
    
    case 'api_getEndlineData': {
      const zoneArg = typeof params[0] === 'string' ? params[0] : params[0]?.zone;
      let data = db.endline_reports || [];
      const zClean = String(zoneArg || '').trim().toUpperCase();
      if (zClean && zClean !== 'ALL' && zClean !== 'COMMON' && zClean !== 'SYSTEM' && zClean !== 'WORKORDER' && zClean !== 'SELECT...') {
        const zoneRows = db.zone || [];
        data = data.filter((r: any) => isRecordMatchingZone(r, zClean, zoneRows, db.workorders || []));
      }
      return data;
    }
    
    case 'api_getAQLData': {
      const zoneArg = typeof params[0] === 'string' ? params[0] : params[0]?.zone;
      let data = db.aql_reports || [];
      const zClean = String(zoneArg || '').trim().toUpperCase();
      if (zClean && zClean !== 'ALL' && zClean !== 'COMMON' && zClean !== 'SYSTEM' && zClean !== 'WORKORDER' && zClean !== 'SELECT...') {
        const zoneRows = db.zone || [];
        data = data.filter((r: any) => isRecordMatchingZone(r, zClean, zoneRows, db.workorders || []));
      }
      return data;
    }
    
    case 'api_getFinalAuditData': {
      const zoneArg = typeof params[0] === 'string' ? params[0] : params[0]?.zone;
      let data = db.final_reports || [];
      const zClean = String(zoneArg || '').trim().toUpperCase();
      if (zClean && zClean !== 'ALL' && zClean !== 'COMMON' && zClean !== 'SYSTEM' && zClean !== 'WORKORDER' && zClean !== 'SELECT...') {
        const zoneRows = db.zone || [];
        data = data.filter((r: any) => isRecordMatchingZone(r, zClean, zoneRows, db.workorders || []));
      }
      return data;
    }
    
    case 'api_deleteMaterialData': {
      const id = params[0];
      db.material_reports = (db.material_reports || []).filter((r: any) => String(r.id) !== String(id));
      writeLocalDb(db);
      return { success: true };
    }
    
    case 'api_deleteCuttingData': {
      const id = params[0];
      db.cutting_reports = (db.cutting_reports || []).filter((r: any) => String(r.id) !== String(id));
      writeLocalDb(db);
      return { success: true };
    }
    
    case 'api_deleteInlineData': {
      const id = params[0];
      db.sewing_reports = (db.sewing_reports || []).filter((r: any) => String(r.id) !== String(id));
      writeLocalDb(db);
      return { success: true };
    }
    
    case 'api_deleteEndlineData': {
      const id = params[0];
      db.endline_reports = (db.endline_reports || []).filter((r: any) => String(r.id) !== String(id));
      writeLocalDb(db);
      return { success: true };
    }
    
    case 'api_deleteAQLData': {
      const id = params[0];
      db.aql_reports = (db.aql_reports || []).filter((r: any) => String(r.id) !== String(id));
      writeLocalDb(db);
      return { success: true };
    }
    
    case 'api_deleteFinalAuditData': {
      const id = params[0];
      db.final_reports = (db.final_reports || []).filter((r: any) => String(r.id) !== String(id));
      writeLocalDb(db);
      return { success: true };
    }

    case 'api_getREPORTS_SOPData': {
      const zone = params[0]?.zone;
      const userCode = params[0]?.userCode;
      const userRole = params[0]?.userRole;
      const username = params[0]?.username;
      
      let data = db.reports_sop || [];
      
      // SOP & Audit guidelines are corporate-wide documents that must be accessible across all devices and zones
      if (zone && zone !== 'ALL' && zone !== 'COMMON' && userRole !== 'ADMIN') {
        const targetZone = String(zone).trim().toUpperCase();
        const filtered = data.filter((r: any) => {
          const rZone = String(r.zone || r.location || '').trim().toUpperCase();
          return !rZone || rZone === targetZone || rZone === 'ALL' || rZone === 'COMMON';
        });
        if (filtered.length > 0) {
          data = filtered;
        }
      }
      
      const deletedList = db.deleted_sop_ids || [];
      return [...data, { id: '__DELETED_SOP_IDS__', deletedList: deletedList }];
    }

    case 'api_saveREPORTS_SOP': {
      db.reports_sop = db.reports_sop || [];
      const report = params[0];
      report.id = report.id || 'sop-' + Math.random().toString(36).substr(2, 9);
      if (!report.timestamp) report.timestamp = new Date().toISOString();
      
      const existingIdx = db.reports_sop.findIndex((r: any) => 
        (report.id && String(r.id) === String(report.id)) ||
        (report.driveFileId && r.driveFileId && String(r.driveFileId) === String(report.driveFileId)) ||
        (report.title && r.title && String(r.title).trim().toLowerCase() === String(report.title).trim().toLowerCase() && r.attachmentUrl === report.attachmentUrl)
      );
      if (existingIdx !== -1) {
        db.reports_sop[existingIdx] = { ...db.reports_sop[existingIdx], ...report };
      } else {
        db.reports_sop.unshift(report);
      }
      writeLocalDb(db);
      return { success: true, id: report.id };
    }

    case 'api_deleteREPORTS_SOP': {
      const id = params[0];
      const sops = db.reports_sop || [];
      const itemToDelete = sops.find((r: any) => String(r.id) === String(id));
      if (itemToDelete && itemToDelete.attachmentUrl && itemToDelete.attachmentUrl.startsWith('/uploads/')) {
        const fileName = itemToDelete.attachmentUrl.replace('/uploads/', '');
        const filePath = path.join(process.cwd(), 'uploads', fileName);
        if (fs.existsSync(filePath)) {
          try {
            fs.unlinkSync(filePath);
            console.log(`[LOCAL SAVER via API] Successfully deleted physical file at: ${filePath}`);
          } catch (err) {
            console.error(`[LOCAL SAVER via API ERROR] Failed to delete file at: ${filePath}`, err);
          }
        }
      }
      db.reports_sop = sops.filter((r: any) => String(r.id) !== String(id));
      
      db.deleted_sop_ids = db.deleted_sop_ids || [];
      if (!db.deleted_sop_ids.includes(String(id))) {
        db.deleted_sop_ids.push(String(id));
      }
      writeLocalDb(db);
      return { success: true };
    }

    case 'api_uploadSOPFile': {
      try {
        const fileName = params[0];
        const rawBase64 = params[1];
        const mimeType = params[2];
        
        if (!fileName || !rawBase64) {
          return { success: false, error: "Missing physical fileName or base64Data contents." };
        }
        
        const cleanBase64 = rawBase64.replace(/^data:.*;base64,/, "");
        const buffer = Buffer.from(cleanBase64, "base64");
        
        const timestamp = Date.now();
        const safeName = `${timestamp}-${fileName.replace(/[^a-zA-Z0-9.-]/g, "_")}`;
        const uploadsDir = path.join(process.cwd(), "uploads");
        if (!fs.existsSync(uploadsDir)) {
          fs.mkdirSync(uploadsDir, { recursive: true });
        }
        const filePath = path.join(uploadsDir, safeName);
        
        fs.writeFileSync(filePath, buffer);
        
        const relativeUrl = `/uploads/${safeName}`;
        console.log(`[LOCAL SAVER via API] PDF uploaded successfully. Saved locally to: ${filePath}`);
        
        return {
          success: true,
          url: relativeUrl,
          downloadUrl: relativeUrl,
          id: `local-${timestamp}`,
          name: safeName
        };
      } catch (e: any) {
        console.error("[LOCAL SAVER via API ERROR]", e);
        return { success: false, error: e.message || "Failed to save file on server." };
      }
    }
    
    case 'api_bulkSave': {
      const sheetName = String(params[0] || '').toUpperCase();
      const records = params[1] || [];
      records.forEach((r: any) => {
        r.id = r.id || 'bulk-' + Math.random().toString(36).substr(2, 9);
        if (!r.timestamp) r.timestamp = new Date().toISOString();
      });
      
      const keyMap: any = {
        'USERS': 'users',
        'WORKORDER': 'workorders',
        'MATERIAL REPORT': 'material_reports',
        'CUTTING QUALITY': 'cutting_reports',
        'INLINE': 'sewing_reports',
        'SEWING DEFECT': 'sewing_reports',
        '8ROUND SYSTEM': 'sewing_reports',
        'ENDLINE QUALITY': 'endline_reports',
        'AQL REPORT': 'aql_reports',
        'FINAL AUDIT': 'final_reports',
        'REWORK': 'rework_reports',
        'ADMIN': 'admin_logs'
      };
      const dbKey = keyMap[sheetName] || sheetName;
      db[dbKey] = db[dbKey] || [];

      if (sheetName.includes('ENDLINE')) {
        records.forEach((r: any) => {
          const woIdentifier = String(r.wo || r.workorderNumber || '').trim();
          if (woIdentifier) {
            db.workorders = db.workorders || [];
            const matchedWO = db.workorders.find((w: any) => 
              String(w.workorderNumber || '').trim().toUpperCase() === woIdentifier.toUpperCase() ||
              String(w.id || '').trim().toUpperCase() === woIdentifier.toUpperCase()
            );
            const targetQty = Number(matchedWO?.quantity || matchedWO?.orderQty || r.totalQty || 0);
            if (targetQty > 0) {
              const existingPassed = db.endline_reports
                .filter((er: any) => {
                  const rWo = String(er.wo || er.workorderNumber || '').trim().toUpperCase();
                  return rWo === woIdentifier.toUpperCase() && String(er.id) !== String(r.id);
                })
                .reduce((sum: number, er: any) => sum + (Number(er.passQty) || 0), 0);

              const remaining = Math.max(0, targetQty - existingPassed);
              const attemptedPass = Number(r.passQty) || 0;
              if (attemptedPass > remaining) {
                r.passQty = String(remaining);
                if (Number(r.checkedQty) > 0 && Number(r.checkedQty) >= attemptedPass) {
                  r.checkedQty = String(remaining);
                }
              }

              const newTotalPassed = existingPassed + (Number(r.passQty) || 0);
              r.totalQty = String(targetQty);
              r.openQty = String(Math.max(0, targetQty - newTotalPassed));

              if (newTotalPassed >= targetQty) {
                r.moveToAQL = true;
                if (matchedWO && matchedWO.status !== 'FINAL' && matchedWO.status !== 'COMPLETED') {
                  matchedWO.status = 'AQL';
                }
              }
            }
          }
        });
      }

      db[dbKey].push(...records);
      writeLocalDb(db);
      return { success: true, count: records.length };
    }
    
    case 'api_getCustomerComplaints': {
      let data = db.customer_complaints || [];
      const zoneArg = typeof params[0] === 'string' ? params[0] : params[0]?.zone;
      if (zoneArg && zoneArg !== 'ALL') {
        const zTarget = String(zoneArg).trim().toUpperCase();
        data = data.filter((r: any) => {
          const rZone = String(r.zone || r.location || '').trim().toUpperCase();
          return !rZone || rZone === 'ALL' || rZone === zTarget;
        });
      }
      return data;
    }

    case 'api_saveCustomerComplaint': {
      db.customer_complaints = db.customer_complaints || [];
      const complaint = params[0] || {};
      const id = complaint.id || ('cc-' + Date.now() + '-' + Math.random().toString(36).substr(2, 7));
      complaint.id = id;
      if (!complaint.timestamp) complaint.timestamp = new Date().toISOString();

      if (Array.isArray(complaint.images)) {
        complaint.images = complaint.images.map((img: any) => {
          if (typeof img === 'string') {
            if (img.startsWith('data:image')) return null;
            return img;
          }
          if (img && typeof img === 'object') {
            const url = img.url || img.downloadUrl || '';
            if (url && url.startsWith('data:image')) {
              return null;
            }
            return img;
          }
          return null;
        }).filter(Boolean);
      }

      const existingIndex = db.customer_complaints.findIndex((item: any) => String(item.id) === String(id));
      if (existingIndex !== -1) {
        db.customer_complaints[existingIndex] = { ...db.customer_complaints[existingIndex], ...complaint };
      } else {
        db.customer_complaints.unshift(complaint);
      }
      writeLocalDb(db);
      return { success: true, id };
    }

    case 'api_deleteCustomerComplaint': {
      const id = params[0];
      db.customer_complaints = db.customer_complaints || [];
      db.customer_complaints = db.customer_complaints.filter((item: any) => String(item.id) !== String(id));
      writeLocalDb(db);
      return { success: true };
    }

    case 'api_saveMaterialReportBulk': {
      const data = params[0] || {};
      const { zone, billNo, supplierName, grn, materialType, materialCategory, itemType, checkingDate, receivedDate, remarks, inspector, timestamp, items } = data;
      if (!items || !Array.isArray(items)) return { success: true, count: 0 };
      
      const mappedItems = items.map((item: any) => ({
        zone: zone || "",
        billNo: billNo || "",
        supplierName: supplierName || "",
        grn: grn || "",
        receivedDate: receivedDate || "",
        checkingDate: checkingDate || "",
        materialType: materialType || materialCategory || item.materialType || item.materialCategory || "Packing Material",
        itemType: item.itemType || itemType || "",
        itemName: item.itemName || "",
        uom: item.uom || "",
        receivedQuantity: item.receivedQuantity || 0,
        checkedQuantity: item.checkedQuantity || 0,
        passQuantity: item.passQuantity || 0,
        rejectedQuantity: item.rejectedQuantity || 0,
        itemRemarks: item.remarks || "",
        generalRemarks: remarks || "",
        inspector: inspector || "",
        timestamp: timestamp || new Date().toISOString(),
        id: 'bulk-' + Math.random().toString(36).substr(2, 9)
      }));
      
      db.material_reports = db.material_reports || [];
      db.material_reports.unshift(...mappedItems);
      writeLocalDb(db);
      return { success: true, count: items.length, total: items.length };
    }
    
    case 'api_getDataBySheet': {
      const sheetName = String(params[0] || '').trim().toUpperCase();
      if (sheetName === 'ITEMS' || sheetName === 'ITEM') {
        const items = getMasterCommonItems(db);
        return items.map((it: string) => ({ ITEMS: it, itemName: it, id: it }));
      }
      if (sheetName === 'SUPPLIERS' || sheetName === 'SUPPLIER') {
        const sups = getMasterCommonSuppliers(db);
        return sups.map((s: string) => ({ SUPPLIERS: s, supplierName: s, id: s }));
      }
      if (sheetName === 'USERS') return db.users || [];
      if (sheetName === 'ZONE') return db.zone || [];
      if (sheetName === 'UNIT') return db.unit || [];
      if (sheetName === 'MATERIAL REPORT' || sheetName === 'MATERIAL') return db.material_reports || [];
      if (sheetName === 'SETTINGS') return [db.settings?.SETTINGS || db.settings?.GLOBAL || {}];
      return [];
    }

    default:
      console.warn(`[LOCAL DB FALLBACK] Unknown action requested: ${action}`);
      return { success: false, error: `Method ${action} not supported locally.` };
  }
}

async function startServer() {
  // Ensure local DB is initialized in RAM on boot and pre-warm read cache synchronously for <5ms first requests
  const bootDb = readLocalDb();
  try {
    const bootSpId = resolveDefaultSpreadsheetId();
    const spIds = Array.from(new Set([bootSpId, ""]));
    const bootTs = Date.now();
    if (Array.isArray(bootDb.users) && bootDb.users.length > 0) {
      const initPayload = compactOutgoingPayload('api_getInitialData', executeLocalAction('api_getInitialData', [{ zone: "ALL" }]));
      spIds.forEach(sp => {
        apiReadCache.set(buildNormalizedReadCacheKey('api_getInitialData', [{ zone: "ALL" }], sp), { timestamp: bootTs, data: initPayload });
        apiReadCache.set(buildNormalizedReadCacheKey('api_getUsers', [], sp), { timestamp: bootTs, data: bootDb.users });
      });
    }
    if (Array.isArray(bootDb.zone) && bootDb.zone.length > 0) {
      spIds.forEach(sp => {
        apiReadCache.set(buildNormalizedReadCacheKey('api_getZoneMappings', [], sp), { timestamp: bootTs, data: bootDb.zone });
      });
    }
    if (Array.isArray(bootDb.workorders) && bootDb.workorders.length > 0) {
      spIds.forEach(sp => {
        apiReadCache.set(buildNormalizedReadCacheKey('api_getWorkorders', [], sp), { timestamp: bootTs, data: bootDb.workorders });
      });
    }
    if (Array.isArray(bootDb.cutting_reports) && bootDb.cutting_reports.length > 0) {
      spIds.forEach(sp => {
        apiReadCache.set(buildNormalizedReadCacheKey('api_getCuttingData', [], sp), { timestamp: bootTs, data: bootDb.cutting_reports });
      });
    }
    if (Array.isArray(bootDb.sewing_reports) && bootDb.sewing_reports.length > 0) {
      spIds.forEach(sp => {
        apiReadCache.set(buildNormalizedReadCacheKey('api_getInlineData', [], sp), { timestamp: bootTs, data: bootDb.sewing_reports });
        apiReadCache.set(buildNormalizedReadCacheKey('api_get8ROUNDSYSTEMData', [], sp), { timestamp: bootTs, data: bootDb.sewing_reports });
      });
    }
    if (Array.isArray(bootDb.endline_reports)) {
      spIds.forEach(sp => {
        apiReadCache.set(buildNormalizedReadCacheKey('api_getEndlineData', [], sp), { timestamp: bootTs, data: bootDb.endline_reports });
      });
    }
    if (Array.isArray(bootDb.aql_reports)) {
      spIds.forEach(sp => {
        apiReadCache.set(buildNormalizedReadCacheKey('api_getAQLData', [], sp), { timestamp: bootTs, data: bootDb.aql_reports });
      });
    }
    if (Array.isArray(bootDb.final_reports)) {
      spIds.forEach(sp => {
        apiReadCache.set(buildNormalizedReadCacheKey('api_getFinalAuditData', [], sp), { timestamp: bootTs, data: bootDb.final_reports });
      });
    }
    if (Array.isArray(bootDb.customer_complaints) && bootDb.customer_complaints.length > 0) {
      spIds.forEach(sp => {
        apiReadCache.set(buildNormalizedReadCacheKey('api_getCustomerComplaints', [], sp), { timestamp: bootTs, data: bootDb.customer_complaints });
      });
    }
    if (Array.isArray(bootDb.reports_sop)) {
      spIds.forEach(sp => {
        apiReadCache.set(buildNormalizedReadCacheKey('api_getREPORTS_SOPData', [], sp), { timestamp: bootTs, data: bootDb.reports_sop });
      });
    }
    if (Array.isArray(bootDb.admin_logs)) {
      spIds.forEach(sp => {
        apiReadCache.set(buildNormalizedReadCacheKey('api_getAdminLogs', [], sp), { timestamp: bootTs, data: bootDb.admin_logs });
      });
    }
    if (Array.isArray(bootDb.material_reports) && bootDb.material_reports.length > 0) {
      spIds.forEach(sp => {
        apiReadCache.set(buildNormalizedReadCacheKey('api_getMaterialData', [], sp), { timestamp: bootTs, data: bootDb.material_reports });
      });
    }
  } catch (bootCacheErr) {}

  // Run Firestore checks & cloud auto-heal asynchronously so server binds to port 3000 immediately
  (async () => {
    try {
      await checkFirestoreAvailability();
      if (isFirestoreAvailable) {
        console.log("[BOOT] Pulling latest table data from Firestore cloud database...");
        await pullFromFirestore().catch(() => {});
      }
      const fsConfig = await getFirestoreConfig();
      if (fsConfig) {
        if (fsConfig.gasUrl && (fsConfig.gasUrl.includes("AKfycbzyJE21jeRLP") || fsConfig.gasUrl.includes("AKfycbwK") || fsConfig.gasUrl.includes("AKfycbwovJafP") || fsConfig.gasUrl.includes("AKfycbwD3") || fsConfig.gasUrl.includes("AKfycbzbw") || fsConfig.gasUrl.includes("AKfycbzHWM"))) {
          await saveFirestoreConfig(USER_SHEET_URL, fsConfig.spreadsheetId || "BOUND_TO_SCRIPT", fsConfig.gasDriveUrl || "");
          console.log(`[BOOT AUTO-HEAL] Updated Firestore GAS URL to new endpoint: ${USER_SHEET_URL}`);
        } else if (fsConfig.gasUrl && !fs.existsSync(CONFIG_FILE)) {
          fs.writeFileSync(CONFIG_FILE, fsConfig.gasUrl.trim());
          console.log(`[BOOT AUTO-HEAL] Restored missing GAS URL from Firestore: ${fsConfig.gasUrl}`);
        }
        if (fsConfig.spreadsheetId && !fs.existsSync(SPREADSHEET_FILE)) {
          fs.writeFileSync(SPREADSHEET_FILE, fsConfig.spreadsheetId.trim());
          console.log(`[BOOT AUTO-HEAL] Restored missing SPREADSHEET ID from Firestore: ${fsConfig.spreadsheetId}`);
        }
        if (fsConfig.gasDriveUrl && !fs.existsSync(CONFIG_DRIVE_FILE)) {
          fs.writeFileSync(CONFIG_DRIVE_FILE, fsConfig.gasDriveUrl.trim());
          console.log(`[BOOT AUTO-HEAL] Restored missing GAS DRIVE URL from Firestore: ${fsConfig.gasDriveUrl}`);
        }
      }
    } catch (err: any) {
      console.warn("[BOOT AUTO-HEAL] Non-blocking Firestore notice:", err.message);
    }
  })();

  // Start immediate live Google Sheets pre-warming right away so first page load hits warm cache
  syncGoogleSheetsData(false);

  const app = express();
  const PORT = 3000;

  app.use(express.json({ limit: '50mb' }));
  app.use(express.urlencoded({ extended: true, limit: '50mb' }));

  // Gzip compression for /api/* JSON payloads (> 1KB) without touching Vite middleware routes
  app.use('/api', (req, res, next) => {
    const acceptEncoding = String(req.headers['accept-encoding'] || '');
    if (!acceptEncoding.includes('gzip')) {
      return next();
    }
    const origJson = res.json.bind(res);
    res.json = ((body: any) => {
      try {
        const jsonStr = JSON.stringify(body);
        if (!jsonStr || Buffer.byteLength(jsonStr, 'utf8') < 1024) {
          return origJson(body);
        }
        gzipAsync(jsonStr)
          .then((compressed) => {
            if (res.headersSent) return;
            res.setHeader('Content-Encoding', 'gzip');
            res.setHeader('Vary', 'Accept-Encoding');
            res.setHeader('Content-Type', 'application/json; charset=utf-8');
            res.send(compressed);
          })
          .catch(() => {
            if (!res.headersSent) origJson(body);
          });
        return res;
      } catch (e) {
        return origJson(body);
      }
    }) as any;
    next();
  });

  // API Proxy for Google Apps Script
  app.get("/api/config", async (req, res) => {
    let fileUrl = null;
    let fileSpreadsheetId = null;
    let fileDriveUrl = null;
    try {
      if (fs.existsSync(CONFIG_FILE)) {
        fileUrl = fs.readFileSync(CONFIG_FILE, 'utf8').trim();
      }
      if (fs.existsSync(SPREADSHEET_FILE)) {
        fileSpreadsheetId = fs.readFileSync(SPREADSHEET_FILE, 'utf8').trim();
      }
      if (fs.existsSync(CONFIG_DRIVE_FILE)) {
        fileDriveUrl = fs.readFileSync(CONFIG_DRIVE_FILE, 'utf8').trim();
      }
    } catch (e) {}

    // Load from Firestore as well to auto-heal
    let fsUrl = "";
    let fsSpreadsheetId = "";
    let fsDriveUrl = "";
    const fsConfig = await getFirestoreConfig();
    if (fsConfig) {
      fsUrl = fsConfig.gasUrl;
      fsSpreadsheetId = fsConfig.spreadsheetId;
      fsDriveUrl = fsConfig.gasDriveUrl || "";

      // Auto-heal local files from Firestore configuration independently
      if (fsUrl && fsUrl !== fileUrl && !fsUrl.includes("AKfycbzyJE21jeRLP") && !fsUrl.includes("AKfycbwK") && !fsUrl.includes("AKfycbwovJafP") && !fsUrl.includes("AKfycbwD3") && !fsUrl.includes("AKfycbzbw") && !fsUrl.includes("AKfycbzHWM")) {
        try {
          fs.writeFileSync(CONFIG_FILE, fsUrl.trim());
          console.log(`[AUTO-HEAL SERVER] Recreated CONFIG_FILE from Firestore: ${fsUrl}`);
          fileUrl = fsUrl;
        } catch (e) {}
      }
      if (fsSpreadsheetId && fsSpreadsheetId !== fileSpreadsheetId) {
        try {
          fs.writeFileSync(SPREADSHEET_FILE, fsSpreadsheetId.trim());
          console.log(`[AUTO-HEAL SERVER] Recreated SPREADSHEET_FILE from Firestore: ${fsSpreadsheetId}`);
          fileSpreadsheetId = fsSpreadsheetId;
        } catch (e) {}
      }
      if (fsDriveUrl && fsDriveUrl !== fileDriveUrl) {
        try {
          fs.writeFileSync(CONFIG_DRIVE_FILE, fsDriveUrl.trim());
          console.log(`[AUTO-HEAL SERVER] Recreated CONFIG_DRIVE_FILE from Firestore: ${fsDriveUrl}`);
          fileDriveUrl = fsDriveUrl;
        } catch (e) {}
      }
    }

    const envUrl = process.env.VITE_GAS_URL;
    const hasEnv = !!envUrl && !envUrl.includes("REPLACE_WITH");

    const finalUrlExists = hasEnv || !!fileUrl || !!fsUrl || !!HARDCODED_GAS_URL;

    res.json({
      hasGasUrl: finalUrlExists,
      gasUrlPlaceholder: envUrl?.includes("REPLACE_WITH"),
      isPermanent: !!fileUrl || hasEnv || !!fsUrl || !!HARDCODED_GAS_URL,
      source: fileUrl ? 'file' : (fsUrl ? 'firestore' : (hasEnv ? 'env' : 'hardcoded')),
      gasUrl: fileUrl || fsUrl || (hasEnv ? envUrl : HARDCODED_GAS_URL),
      spreadsheetId: fileSpreadsheetId || fsSpreadsheetId || process.env.VITE_SPREADSHEET_ID || "BOUND_TO_SCRIPT",
      gasDriveUrl: fileDriveUrl || fsDriveUrl || HARDCODED_DRIVE_URL || ""
    });
  });

  app.get("/api/code-gs", (req, res) => {
    try {
      const codePath = path.join(process.cwd(), "Code.gs");
      if (fs.existsSync(codePath)) {
        const content = fs.readFileSync(codePath, "utf8");
        res.setHeader("Content-Type", "text/plain");
        return res.send(content);
      }
      res.status(404).send("Code.gs not found");
    } catch (e: any) {
      res.status(500).send("Failed to read Code.gs: " + e.message);
    }
  });

  // In-memory cache for proxied Google Drive images (Key: driveId, Value: { buffer, contentType, timestamp })
  const driveImageCache = new Map<string, { buffer: Buffer; contentType: string; timestamp: number }>();
  const MAX_CACHE_ITEMS = 200;
  const CACHE_TTL_MS = 1000 * 60 * 60 * 24; // 24 hours

  // Google Drive & Cloud Image Proxy Endpoint
  app.get("/api/drive-proxy", async (req, res) => {
    try {
      let driveId = String(req.query.id || req.query.driveId || "").trim();
      const rawUrl = String(req.query.url || "").trim();

      if (!driveId && rawUrl) {
        const matchD = rawUrl.match(/\/d\/([a-zA-Z0-9_-]{20,})/i);
        const matchId = rawUrl.match(/[?&]id=([a-zA-Z0-9_-]{20,})/i);
        const matchLh3 = rawUrl.match(/googleusercontent\.com\/d\/([a-zA-Z0-9_-]{20,})/i);
        driveId = (matchD && matchD[1]) || (matchId && matchId[1]) || (matchLh3 && matchLh3[1]) || "";
        if (!driveId && /^[a-zA-Z0-9_-]{20,60}$/.test(rawUrl)) {
          driveId = rawUrl;
        }
      }

      if (!driveId) {
        return res.status(400).send("Missing Google Drive file ID or URL parameter.");
      }

      const isDownloadReq = req.query.download === 'true' || req.query.dl === '1';
      const customFilename = typeof req.query.filename === 'string' && req.query.filename.trim() ? req.query.filename.trim() : '';

      // Check In-Memory Cache for instant sub-millisecond response
      const cached = driveImageCache.get(driveId);
      if (cached && Date.now() - cached.timestamp < CACHE_TTL_MS) {
        res.setHeader("Content-Type", cached.contentType);
        res.setHeader("Cache-Control", "public, max-age=604800, immutable");
        res.setHeader("Access-Control-Allow-Origin", "*");
        res.setHeader("X-Cache", "HIT");
        if (isDownloadReq) {
          const ext = cached.contentType.includes("pdf") ? ".pdf" : (cached.contentType.includes("png") ? ".png" : ".jpg");
          const dlName = customFilename || `file-${driveId}${ext}`;
          res.setHeader("Content-Disposition", `attachment; filename="${dlName}"`);
        }
        return res.send(cached.buffer);
      }

      const candidateUrls = [
        `https://drive.google.com/uc?export=download&id=${driveId}`,
        `https://drive.google.com/uc?export=view&id=${driveId}`,
        `https://lh3.googleusercontent.com/d/${driveId}=s1600`,
        `https://drive.google.com/thumbnail?id=${driveId}&sz=w1600`
      ];

      for (const targetUrl of candidateUrls) {
        try {
          const controller = new AbortController();
          const timeoutId = setTimeout(() => controller.abort(), 8000);

          const response = await fetch(targetUrl, {
            headers: {
              "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
              "Accept": "application/pdf,image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8"
            },
            redirect: "follow",
            signal: controller.signal as any
          });
          clearTimeout(timeoutId);

          if (response.ok) {
            const contentType = response.headers.get("content-type") || "";
            const isImage = contentType.startsWith("image/");
            const isPdf = contentType.includes("pdf") || contentType.startsWith("application/pdf");
            const isOctet = contentType.includes("octet-stream") || contentType.includes("binary");

            if (isImage || isPdf || isOctet) {
              const arrayBuffer = await response.arrayBuffer();
              const buffer = Buffer.from(arrayBuffer);
              const resolvedContentType = isImage ? contentType : (isPdf ? "application/pdf" : "image/jpeg");

              // Store in LRU cache
              if (driveImageCache.size >= MAX_CACHE_ITEMS) {
                const oldestKey = driveImageCache.keys().next().value;
                if (oldestKey) driveImageCache.delete(oldestKey);
              }
              driveImageCache.set(driveId, { buffer, contentType: resolvedContentType, timestamp: Date.now() });

              res.setHeader("Content-Type", resolvedContentType);
              res.setHeader("Cache-Control", "public, max-age=604800, immutable");
              res.setHeader("Access-Control-Allow-Origin", "*");
              res.setHeader("X-Cache", "MISS");
              if (isDownloadReq) {
                const ext = isPdf ? ".pdf" : (resolvedContentType.includes("png") ? ".png" : ".jpg");
                const dlName = customFilename || `file-${driveId}${ext}`;
                res.setHeader("Content-Disposition", `attachment; filename="${dlName}"`);
              }
              return res.send(buffer);
            }
          }
        } catch (fetchErr) {
          // try next candidate URL
        }
      }

      // Fallback redirect to direct thumbnail if server proxy fails
      return res.redirect(`https://drive.google.com/thumbnail?id=${driveId}&sz=w1200`);
    } catch (err: any) {
      console.error("[DRIVE PROXY] Error proxying Google Drive file:", err);
      res.status(500).send("Failed to proxy image");
    }
  });

  app.post("/api/save-config", async (req, res) => {
    const { url, spreadsheetId, driveUrl } = req.body;
    
    try {
      if (url) {
        if (!url.startsWith("https://script.google.com/macros/s/")) {
          return res.status(400).json({ success: false, error: "Invalid Google Script URL" });
        }
        fs.writeFileSync(CONFIG_FILE, url.trim());
        console.log(`[CONFIG] Permanent GAS URL saved to ${CONFIG_FILE}`);
      }
      
      if (spreadsheetId) {
        fs.writeFileSync(SPREADSHEET_FILE, spreadsheetId.trim());
        console.log(`[CONFIG] Permanent Spreadsheet ID saved to ${SPREADSHEET_FILE}`);
      }

      if (driveUrl) {
        if (!driveUrl.startsWith("https://script.google.com/macros/s/")) {
          return res.status(400).json({ success: false, error: "Invalid Google Drive Script URL" });
        }
        fs.writeFileSync(CONFIG_DRIVE_FILE, driveUrl.trim());
        console.log(`[CONFIG] Permanent GAS DRIVE URL saved to ${CONFIG_DRIVE_FILE}`);
      }

      // Sync the new configuration changes to Firestore
      try {
        await saveFirestoreConfig(url || "", spreadsheetId || "", driveUrl || "");
      } catch (fsErr: any) {
        console.warn("[CONFIG] Non-blocking Firestore sync warning:", fsErr.message);
      }
      
      res.json({ success: true, message: "Configuration saved permanently on server" });
    } catch (e: any) {
      console.error("[CONFIG] Failed to save config:", e);
      res.status(500).json({ success: false, error: "Failed to write configuration to server storage: " + e.message });
    }
  });

  app.post("/api/clear-config", async (req, res) => {
    try {
      if (fs.existsSync(CONFIG_FILE)) {
        try { fs.unlinkSync(CONFIG_FILE); } catch (e) {}
      }
      if (fs.existsSync(SPREADSHEET_FILE)) {
        try { fs.unlinkSync(SPREADSHEET_FILE); } catch (e) {}
      }
      if (fs.existsSync(CONFIG_DRIVE_FILE)) {
        try { fs.unlinkSync(CONFIG_DRIVE_FILE); } catch (e) {}
      }
      
      cachedFsConfig = null;
      lastFsFetchTime = 0;
      
      await saveFirestoreConfig("", "", "", true);
      
      console.log("[CONFIG] Cleared configuration files and Firestore backup permanently.");
      res.json({ success: true, message: "Configuration cleared permanently on server" });
    } catch (e: any) {
      console.error("[CONFIG] Failed to clear config:", e);
      res.status(500).json({ success: false, error: "Failed to clear configuration: " + e.message });
    }
  });

  // Dedicated REST system endpoints for Maintenance & Online Users Monitor
  app.get("/api/system/maintenance", (req, res) => {
    const db = readLocalDb();
    const maintenanceLogs = (db.admin_logs || []).filter((l: any) => l.module === 'SYSTEM' || String(l.action).includes('MAINTENANCE'));
    return res.json({
      success: true,
      maintenance: db.maintenance || {
        enabled: false,
        message: 'System is currently undergoing scheduled maintenance. Please check back shortly.',
        setAt: '',
        setBy: ''
      },
      logs: maintenanceLogs
    });
  });

  app.post("/api/system/maintenance", (req, res) => {
    const db = readLocalDb();
    const { enabled, message, setBy } = req.body || {};
    const finalEnabled = !!enabled;
    const finalMessage = (message && String(message).trim()) || db.maintenance?.message || 'System is currently undergoing scheduled maintenance. Please check back shortly.';
    const finalSetBy = setBy || 'ADMIN';
    const nowIso = new Date().toISOString();

    db.maintenance = {
      enabled: finalEnabled,
      message: finalMessage,
      setAt: nowIso,
      setBy: String(finalSetBy)
    };

    // Log this action to admin_logs
    db.admin_logs = db.admin_logs || [];
    db.admin_logs.push({
      timestamp: nowIso,
      module: 'SYSTEM',
      action: 'MAINTENANCE_MODE',
      details: `Application turned ${finalEnabled ? 'OFF (Maintenance Active)' : 'ON (System Live)'}: ${finalMessage}`,
      admin: String(finalSetBy)
    });

    writeLocalDb(db);
    console.log(`[MAINTENANCE] System availability updated: enabled=${finalEnabled}, by=${finalSetBy}`);
    const maintenanceLogs = db.admin_logs.filter((l: any) => l.module === 'SYSTEM' || String(l.action).includes('MAINTENANCE'));
    return res.json({ success: true, maintenance: db.maintenance, logs: maintenanceLogs });
  });

  app.get("/api/system/online-users", (req, res) => {
    const list = getOnlineUsersList();
    return res.json({
      success: true,
      count: list.length,
      users: list
    });
  });

  app.post("/api/system/presence/logout", (req, res) => {
    const { userCode, username } = req.body || {};
    const code = String(userCode || username || '').trim().toUpperCase();
    if (code) {
      activeUsers.delete(code);
      try {
        const db = readLocalDb();
        if (db.presence && db.presence[code]) {
          delete db.presence[code];
          scheduleLocalDbWrite(db);
        }
      } catch (e) {}
    }
    const list = getOnlineUsersList();
    return res.json({ success: true, count: list.length, users: list });
  });

  app.post("/api/system/heartbeat", (req, res) => {
    if (req.body && typeof req.body === 'object') {
      registerUserPresence(req.body);
    }
    const db = readLocalDb();
    const list = getOnlineUsersList();
    const maintenanceLogs = (db.admin_logs || []).filter((l: any) => l.module === 'SYSTEM' || String(l.action).includes('MAINTENANCE'));
    return res.json({
      success: true,
      status: "Connected",
      timestamp: new Date().toISOString(),
      onlineCount: list.length,
      users: list,
      maintenance: db.maintenance || {
        enabled: false,
        message: 'System is currently undergoing scheduled maintenance. Please check back shortly.',
        setAt: '',
        setBy: ''
      },
      logs: maintenanceLogs
    });
  });

  app.post("/api/gas", async (req, res) => {
    try {
      const bodyPayload = { ...req.body };
      const action = bodyPayload.action || 'unknown';

      // Track active user presence if user info is included
      const incomingPresence = bodyPayload.user || bodyPayload.params?.[0]?.user || bodyPayload.params?.[0];
      if (incomingPresence && typeof incomingPresence === 'object') {
        registerUserPresence(incomingPresence);
      }

      // Priority #1: Ultra-fast instant response for system actions (heartbeat, presence, maintenance)
      // These actions are server-authoritative and do NOT require external Google Apps Script execution
      if (action === 'api_ping' || action === 'api_heartbeat') {
        const db = readLocalDb();
        return res.json({ 
          success: true, 
          status: "Connected", 
          timestamp: new Date().toISOString(),
          serverTime: new Date().toISOString(),
          onlineCount: getOnlineUsersList().length,
          users: getOnlineUsersList(),
          maintenance: db.maintenance || {
            enabled: false,
            message: 'System is currently undergoing scheduled maintenance. Please check back shortly.',
            setAt: '',
            setBy: ''
          }
        });
      }

      if (action === 'api_getOnlineUsers') {
        const list = getOnlineUsersList();
        return res.json({
          success: true,
          count: list.length,
          users: list
        });
      }

      if (action === 'api_getMaintenanceStatus') {
        const db = readLocalDb();
        return res.json({
          success: true,
          maintenance: db.maintenance || {
            enabled: false,
            message: 'System is currently undergoing scheduled maintenance. Please check back shortly.',
            setAt: '',
            setBy: ''
          }
        });
      }

      if (action === 'api_setMaintenanceStatus') {
        const result = executeLocalAction('api_setMaintenanceStatus', bodyPayload.params || []);
        return res.json(result);
      }

      // Load Firestore config in case we need to auto-heal
      const fsConfig = await getFirestoreConfig();

      // Priority: 1. Request Header, 2. Persistent File (Setup tool), 3. Firestore, 4. Env Var, 5. Hardcoded Fallbacks
      let gasUrl = req.headers['x-gas-url'];
      let source = 'header';
      
      if (!gasUrl) {
        try {
          if (fs.existsSync(CONFIG_FILE)) {
            gasUrl = fs.readFileSync(CONFIG_FILE, 'utf8').trim();
            source = 'file';
          }
        } catch (e) {}
      }

      if (!gasUrl && fsConfig && fsConfig.gasUrl) {
        gasUrl = fsConfig.gasUrl;
        source = 'firestore';
      }

      if (!gasUrl || (typeof gasUrl === 'string' && gasUrl.includes("REPLACE_WITH_YOUR_EXEC_URL"))) {
        gasUrl = process.env.VITE_GAS_URL;
        source = 'env';
      }

      // Check if env var is actually set
      if (!gasUrl || (typeof gasUrl === 'string' && gasUrl.includes("REPLACE_WITH"))) {
        gasUrl = HARDCODED_GAS_URL;
        source = 'hardcoded';
      }

      const candidateUrls: string[] = [];
      if (gasUrl && typeof gasUrl === 'string') {
        const trimmed = gasUrl.trim();
        if (trimmed && trimmed.startsWith("https://script.google.com/macros/s/") && !candidateUrls.includes(trimmed)) {
          candidateUrls.push(trimmed);
        }
      }
      if (!candidateUrls.includes(USER_SHEET_URL)) {
        candidateUrls.push(USER_SHEET_URL);
      }
      HARDCODED_GAS_URLS.forEach(url => {
        if (!candidateUrls.includes(url)) {
          candidateUrls.push(url);
        }
      });

      if (candidateUrls.length === 0) {
        console.error("[PROXY ERROR] GAS URL missing even after fallbacks.");
        return res.status(500).json({ 
          success: false, 
          error: "CONFIGURATION_REQUIRED",
          details: "Google Sheets Connection not configured. Use the setup tool or add VITE_GAS_URL." 
        });
      }

      // In-flight body preparation: if spreadsheetId is missing from client, inject from server backups and Firestore
      if (!bodyPayload.spreadsheetId) {
        try {
          if (fs.existsSync(SPREADSHEET_FILE)) {
            bodyPayload.spreadsheetId = fs.readFileSync(SPREADSHEET_FILE, 'utf8').trim();
            console.log(`[API PROXY] Recovered spreadsheetId from local file: ${bodyPayload.spreadsheetId}`);
          }
        } catch (e) {}
      }
      if (!bodyPayload.spreadsheetId && fsConfig && fsConfig.spreadsheetId) {
        bodyPayload.spreadsheetId = fsConfig.spreadsheetId;
        console.log(`[API PROXY] Recovered and injected missing spreadsheetId from Firestore: ${fsConfig.spreadsheetId}`);
      }
      if (!bodyPayload.spreadsheetId && process.env.VITE_SPREADSHEET_ID && !process.env.VITE_SPREADSHEET_ID.includes("REPLACE_WITH")) {
        bodyPayload.spreadsheetId = process.env.VITE_SPREADSHEET_ID;
        console.log(`[API PROXY] Recovered and injected spreadsheetId from env: ${bodyPayload.spreadsheetId}`);
      }

      const payloadSize = JSON.stringify(bodyPayload).length;
      console.log(`[API PROXY] Action: ${action} | Size: ${(payloadSize / 1024).toFixed(2)}KB | Pool Size: ${candidateUrls.length} | Source: ${source}`);



      const READ_ACTIONS = new Set([
        'api_getInitialData',
        'api_getWorkorders',
        'api_getUsers',
        'api_getUserSettings',
        'api_getGlobalSettings',
        'api_getZoneMappings',
        'api_getZoneMapping',
        'api_getMaterialData',
        'api_getCuttingData',
        'api_getInlineData',
        'api_getEndlineData',
        'api_getAQLData',
        'api_getFinalAuditData',
        'api_get8ROUNDSYSTEMData',
        'api_getREPORTS_SOPData',
        'api_getCustomerComplaints',
        'api_getAdminLogs',
        'api_getDataBySheet',
        'aggregateZonedData'
      ]);

      const isReadAction = READ_ACTIONS.has(action);
      const isUploadAction = action === 'api_uploadSOPFile' || action === 'api_uploadComplaintImage';
      const forceRemote = bodyPayload.forceRefresh === true || (Array.isArray(bodyPayload.params) && bodyPayload.params.some((p: any) => p && typeof p === 'object' && p.forceRefresh === true));
      const cacheKey = isReadAction ? buildNormalizedReadCacheKey(action, bodyPayload.params || [], bodyPayload.spreadsheetId || '') : '';

      const dedupeSopResult = (rawSop: any, db: any) => {
        const deletedList = db.deleted_sop_ids || [];
        let cleanResult = Array.isArray(rawSop) ? rawSop.filter((r: any) => r && r.id !== '__DELETED_SOP_IDS__') : [];
        if (cleanResult.length === 0 && Array.isArray(db.reports_sop) && db.reports_sop.length > 0) {
          cleanResult = [...db.reports_sop];
        }
        const seenIds = new Set<string>();
        const seenDriveIds = new Set<string>();
        const seenSignatures = new Set<string>();
        const deduped: any[] = [];
        for (const item of cleanResult) {
          if (!item || typeof item !== 'object') continue;
          const id = item.id ? String(item.id).trim().toLowerCase() : '';
          const driveId = item.driveFileId ? String(item.driveFileId).trim().toLowerCase() : '';
          const title = item.title ? String(item.title).trim().toLowerCase() : '';
          const attach = (item.attachmentUrl || item.attachmentName || '').trim().toLowerCase();
          const sig = `${title}:::${attach}`;
          if (id && seenIds.has(id)) continue;
          if (driveId && seenDriveIds.has(driveId)) continue;
          if (title && attach && seenSignatures.has(sig)) continue;
          if (id) seenIds.add(id);
          if (driveId) seenDriveIds.add(driveId);
          if (title && attach) seenSignatures.add(sig);
          deduped.push(item);
        }
        deduped.push({ id: '__DELETED_SOP_IDS__', deletedList });
        return deduped;
      };

      const syncRemoteReadToLocalDb = (act: string, params: any[], parsed: any) => {
        try {
          const db = readLocalDb();
          const hasZoneFilter = Array.isArray(params) && params.some((p: any) => {
            if (typeof p === 'string') {
              const up = p.trim().toUpperCase();
              return up && up !== 'ALL' && up !== 'WORKORDER' && up !== 'COMMON' && up !== 'SYSTEM';
            }
            if (p && typeof p === 'object' && p.zone) {
              const up = String(p.zone).trim().toUpperCase();
              return up && up !== 'ALL' && up !== 'WORKORDER' && up !== 'COMMON' && up !== 'SYSTEM';
            }
            return false;
          });

          const mergeZoned = (existing: any[] = [], incoming: any[] = []) => {
            const map = new Map<string, any>();
            (existing || []).forEach((r: any) => {
              if (!r) return;
              const k = String(r.id || r.workorderNumber || r.wo || r.grn || JSON.stringify(r));
              map.set(k, r);
            });
            incoming.forEach((r: any) => {
              if (!r) return;
              const k = String(r.id || r.workorderNumber || r.wo || r.grn || JSON.stringify(r));
              map.set(k, { ...(map.get(k) || {}), ...r });
            });
            return Array.from(map.values());
          };

          if (act === 'api_getInitialData' && parsed && typeof parsed === 'object') {
            if (Array.isArray(parsed.users) && parsed.users.length > 0) {
              db.users = mergePendingServerUserWrites(parsed.users);
              parsed.users = db.users;
            }
            if (Array.isArray(parsed.workorders)) {
              db.workorders = hasZoneFilter
                ? mergeZoned(db.workorders, parsed.workorders)
                : reconcileRemoteWithLocal('workorders', db.workorders, parsed.workorders, db);
            }
            if (Array.isArray(parsed.zone) && parsed.zone.length > 0) {
              db.zone = parsed.zone;
            }
            if (parsed.settings && typeof parsed.settings === 'object') {
              const compactedSettings = compactSettingsObject(parsed.settings, false);
              db.settings = db.settings || {};
              const reqUserCode = String(params?.[0]?.userCode || '').trim();
              const isUserScoped = compactedSettings.__isUserSettings === true || (reqUserCode && String(params?.[0]?.role || '').toUpperCase() !== 'ADMIN');
              if (reqUserCode && isUserScoped) {
                db.settings[reqUserCode] = compactedSettings;
              } else {
                db.settings['GLOBAL'] = compactedSettings;
                db.settings['SETTINGS'] = compactedSettings;
              }
              if (Array.isArray(compactedSettings.ITEMS) && compactedSettings.ITEMS.length > 0) {
                db.settings.ITEMS = compactedSettings.ITEMS;
                db.settings['GLOBAL'] = db.settings['GLOBAL'] || {};
                db.settings['SETTINGS'] = db.settings['SETTINGS'] || {};
                db.settings['GLOBAL'].ITEMS = compactedSettings.ITEMS;
                db.settings['SETTINGS'].ITEMS = compactedSettings.ITEMS;
              }
              const sups = compactedSettings.SUPPLIERS || compactedSettings.SUPPLIER;
              if (Array.isArray(sups) && sups.length > 0) {
                db.settings.SUPPLIERS = sups;
                db.settings.SUPPLIER = sups;
                db.settings['GLOBAL'] = db.settings['GLOBAL'] || {};
                db.settings['SETTINGS'] = db.settings['SETTINGS'] || {};
                db.settings['GLOBAL'].SUPPLIERS = sups;
                db.settings['GLOBAL'].SUPPLIER = sups;
                db.settings['SETTINGS'].SUPPLIERS = sups;
                db.settings['SETTINGS'].SUPPLIER = sups;
              }
            }
            writeLocalDb(db, false);
            return compactOutgoingPayload(act, parsed);
          }

          if (act === 'api_getUsers' && Array.isArray(parsed)) {
            db.users = mergePendingServerUserWrites(parsed);
            writeLocalDb(db, false);
            return db.users;
          }

          if ((act === 'api_getUserSettings' || act === 'api_getGlobalSettings') && parsed && typeof parsed === 'object') {
            let targetUser = 'GLOBAL';
            if (Array.isArray(params) && params.length > 0) {
              const p = params[0];
              if (typeof p === 'string') targetUser = p;
              else if (p && typeof p === 'object') targetUser = p.userCode || p.target || p.sheetName || 'GLOBAL';
            }
            const settingsObj = compactSettingsObject((parsed.settings && typeof parsed.settings === 'object') ? parsed.settings : parsed, false);
            db.settings = db.settings || {};
            db.settings[targetUser] = settingsObj;
            if (Array.isArray(settingsObj.ITEMS) && settingsObj.ITEMS.length > 0) {
              db.settings.ITEMS = settingsObj.ITEMS;
            }
            const sups = settingsObj.SUPPLIERS || settingsObj.SUPPLIER;
            if (Array.isArray(sups) && sups.length > 0) {
              db.settings.SUPPLIERS = sups;
              db.settings.SUPPLIER = sups;
            }
            if (targetUser === 'GLOBAL' || targetUser === 'SETTINGS') {
              db.settings['GLOBAL'] = settingsObj;
              db.settings['SETTINGS'] = settingsObj;
            } else if (db.users) {
              const uIdx = db.users.findIndex((u: any) =>
                String(u.userCode || '').trim().toUpperCase() === String(targetUser).trim().toUpperCase() ||
                String(u.username || '').trim().toUpperCase() === String(targetUser).trim().toUpperCase()
              );
              if (uIdx !== -1) {
                db.users[uIdx].userSettings = settingsObj;
              }
            }
            writeLocalDb(db, false);
            return compactOutgoingPayload(act, parsed);
          }

          if (Array.isArray(parsed)) {
            if (act === 'api_getWorkorders') {
              db.workorders = hasZoneFilter ? mergeZoned(db.workorders, parsed) : reconcileRemoteWithLocal('workorders', db.workorders, parsed, db);
              writeLocalDb(db, false);
              return hasZoneFilter ? parsed : db.workorders;
            }
            else if (act === 'api_getMaterialData') db.material_reports = hasZoneFilter ? mergeZoned(db.material_reports, parsed) : reconcileRemoteWithLocal('material_reports', db.material_reports, parsed, db);
            else if (act === 'api_getCuttingData') db.cutting_reports = hasZoneFilter ? mergeZoned(db.cutting_reports, parsed) : reconcileRemoteWithLocal('cutting_reports', db.cutting_reports, parsed, db);
            else if (act === 'api_getInlineData' || act === 'api_get8ROUNDSYSTEMData') db.sewing_reports = hasZoneFilter ? mergeZoned(db.sewing_reports, parsed) : reconcileRemoteWithLocal('sewing_reports', db.sewing_reports, parsed, db);
            else if (act === 'api_getEndlineData') {
              db.endline_reports = hasZoneFilter ? mergeZoned(db.endline_reports, parsed) : reconcileRemoteWithLocal('endline_reports', db.endline_reports, parsed, db);
              writeLocalDb(db, false);
              if (!hasZoneFilter) return db.endline_reports;
              const pZone = typeof params?.[0] === 'string' ? params[0] : params?.[0]?.zone;
              const zUp = String(pZone || '').trim().toUpperCase();
              return zUp ? db.endline_reports.filter((r: any) => isRecordMatchingZone(r, zUp, db.zone || [], db.workorders || [])) : db.endline_reports;
            }
            else if (act === 'api_getAQLData') {
              db.aql_reports = hasZoneFilter ? mergeZoned(db.aql_reports, parsed) : reconcileRemoteWithLocal('aql_reports', db.aql_reports, parsed, db);
              writeLocalDb(db, false);
              if (!hasZoneFilter) return db.aql_reports;
              const pZone = typeof params?.[0] === 'string' ? params[0] : params?.[0]?.zone;
              const zUp = String(pZone || '').trim().toUpperCase();
              return zUp ? db.aql_reports.filter((r: any) => isRecordMatchingZone(r, zUp, db.zone || [], db.workorders || [])) : db.aql_reports;
            }
            else if (act === 'api_getFinalAuditData') db.final_reports = hasZoneFilter ? mergeZoned(db.final_reports, parsed) : reconcileRemoteWithLocal('final_reports', db.final_reports, parsed, db);
            else if (act === 'api_getREPORTS_SOPData') {
              const cleanSop = parsed.filter((r: any) => r && r.id !== '__DELETED_SOP_IDS__');
              db.reports_sop = hasZoneFilter ? mergeZoned(db.reports_sop, cleanSop) : reconcileRemoteWithLocal('reports_sop', db.reports_sop, cleanSop, db);
              writeLocalDb(db, false);
              return dedupeSopResult(db.reports_sop, db);
            }
            else if (act === 'api_getCustomerComplaints') db.customer_complaints = hasZoneFilter ? mergeZoned(db.customer_complaints, parsed) : reconcileRemoteWithLocal('customer_complaints', db.customer_complaints, parsed, db);
            else if (act === 'api_getZoneMappings' || act === 'api_getZoneMapping') db.zone = parsed;
            else if (act === 'api_getAdminLogs') db.admin_logs = parsed;
            writeLocalDb(db, false);
          }
          return compactOutgoingPayload(act, parsed);
        } catch (syncErr) {
          return compactOutgoingPayload(act, parsed);
        }
      };

      const fetchAndCacheLiveGasRead = (): Promise<any> => {
        const isMaterialRead = action === 'api_getMaterialData';
        // Route Material reads through fast parallel per-zone sheet sync (instead of one slow combined GAS call that times out).
        // When a single zone is explicitly requested, fetch ONLY that zone tab for ~7-8s refresh speed.
        const effectiveCacheKey = isMaterialRead
          ? buildNormalizedReadCacheKey('api_getMaterialData', [], bodyPayload.spreadsheetId || '')
          : cacheKey;

        if (isMaterialRead) {
          const p0 = bodyPayload.params?.[0];
          const reqZone = String((typeof p0 === 'string' ? p0 : p0?.zone) || 'ALL').trim().toUpperCase();
          const isSpecificZone = reqZone && reqZone !== 'ALL' && reqZone !== 'COMMON' && reqZone !== 'SYSTEM' && reqZone !== 'WORKORDER' && reqZone !== 'SELECT...';
          const healthyUrls = candidateUrls.filter(isUrlHealthy);
          const primaryUrl = (healthyUrls.length > 0 ? healthyUrls : candidateUrls)[0] || USER_SHEET_URL;
          const targetZones = isSpecificZone ? [reqZone] : undefined;

          return fetchMaterialReportsByZoneParallel(primaryUrl, bodyPayload.spreadsheetId || resolveDefaultSpreadsheetId(), targetZones, 120000)
            .then((resList) => {
              if (Array.isArray(resList) && resList.length > 0) {
                return compactOutgoingPayload(action, executeLocalAction(action, bodyPayload.params || []));
              }
              return null;
            });
        }

        if (effectiveCacheKey && !forceRemote && inFlightGasReads.has(effectiveCacheKey)) {
          return inFlightGasReads.get(effectiveCacheKey)!;
        }
        const runFetch = (async () => {
          const healthyUrls = candidateUrls.filter(isUrlHealthy);
          const urlsToTry = healthyUrls.length > 0 ? healthyUrls : candidateUrls;
          let responseData: any = null;
          let success = false;
          const upstreamPayload = bodyPayload;

          for (const targetUrl of urlsToTry) {
            try {
              const controller = new AbortController();
              const timeoutDuration = isMaterialRead
                ? 210000
                : (action === 'api_getAdminLogs' || action === 'api_getInitialData' ? 60000 : 45000);
              const timeoutId = setTimeout(() => controller.abort(), timeoutDuration);
              const response = await fetch(targetUrl, {
                method: "POST",
                body: JSON.stringify(upstreamPayload),
                headers: { "Content-Type": "application/json" },
                redirect: 'follow',
                signal: controller.signal as any
              });
              clearTimeout(timeoutId);

              const text = await response.text();
              if (text.trim().startsWith("<") || text.includes("Page not found") || text.includes("Sorry, unable to open")) {
                markUrlHealth(targetUrl, false, "HTML 404 response");
                continue;
              }
              if (response.ok) {
                try {
                  const parsed = JSON.parse(text);
                  if (parsed && (parsed.success === true || (parsed.success !== false && !parsed.error))) {
                    responseData = parsed;
                    success = true;
                    markUrlHealth(targetUrl, true);
                    break;
                  } else {
                    markUrlHealth(targetUrl, false, parsed?.error || "success=false");
                  }
                } catch (pErr) {
                  markUrlHealth(targetUrl, false, "Non-JSON response");
                }
              } else {
                markUrlHealth(targetUrl, false, `HTTP ${response.status}`);
              }
            } catch (fetchErr: any) {
              markUrlHealth(targetUrl, false, fetchErr.message);
            }
          }

          if (success && responseData !== null && responseData !== undefined) {
            const finalData = syncRemoteReadToLocalDb(action, upstreamPayload.params || [], responseData);
            const nowTs = Date.now();
            lastSyncByAction.set(getCanonicalSyncAction(action), nowTs);
            if (effectiveCacheKey) {
              apiReadCache.set(effectiveCacheKey, { timestamp: nowTs, data: finalData });
            }
            if (isMaterialRead && Array.isArray(finalData)) {
              const zoneFiltered = compactOutgoingPayload(action, executeLocalAction(action, bodyPayload.params || []));
              if (cacheKey && cacheKey !== effectiveCacheKey) {
                apiReadCache.set(cacheKey, { timestamp: nowTs, data: zoneFiltered });
              }
              return zoneFiltered;
            }
            return finalData;
          }
          return null;
        })();

        if (effectiveCacheKey && !forceRemote) {
          inFlightGasReads.set(effectiveCacheKey, runFetch);
          runFetch.finally(() => {
            if (inFlightGasReads.get(effectiveCacheKey) === runFetch) {
              inFlightGasReads.delete(effectiveCacheKey);
            }
          });
        }
        return runFetch;
      };

      if (isReadAction) {
        const freshTtl = getCacheTtlForAction(action);
        const canonAction = getCanonicalSyncAction(action);
        const actionSyncTime = lastSyncByAction.get(canonAction) || 0;
        const dbSnapshot = readLocalDb();
        const hasWarmMaterial = action === 'api_getMaterialData' && Array.isArray(dbSnapshot?.material_reports) && dbSnapshot.material_reports.length > 0;

        if (forceRemote) {
          clearApiReadCache();
        } else if (cacheKey) {
          const cached = apiReadCache.get(cacheKey);
          if (cached) {
            const age = Date.now() - cached.timestamp;
            if (age < freshTtl) {
              return res.json(cached.data);
            }
            if (age < SWR_MAX_AGE) {
              // Stale-While-Revalidate: respond instantly (<1ms) and refresh live Google Sheet in background
              fetchAndCacheLiveGasRead().catch(() => {});
              return res.json(cached.data);
            }
          }

          // Serve immediately from hydrated local DB if this action synced recently OR Material DB is populated (>=1ms gzipped),
          // while coalescing a background live refresh if stale.
          if ((actionSyncTime > 0 && (Date.now() - actionSyncTime < freshTtl)) || hasWarmMaterial) {
            const warmResult = compactOutgoingPayload(action, executeLocalAction(action, bodyPayload.params || []));
            if (warmResult !== undefined && warmResult !== null) {
              apiReadCache.set(cacheKey, {
                timestamp: actionSyncTime > 0 ? actionSyncTime : Date.now() - freshTtl + 60000,
                data: warmResult
              });
              if (actionSyncTime === 0 || (Date.now() - actionSyncTime >= freshTtl)) {
                fetchAndCacheLiveGasRead().catch(() => {});
              }
              return res.json(warmResult);
            }
          }
        }

        const liveData = await fetchAndCacheLiveGasRead();
        if (liveData !== null && liveData !== undefined) {
          return res.json(liveData);
        }

        // Fallback to local integrated DB ONLY if Google Apps Script was unreachable/slow
        // Do NOT stamp this fallback into apiReadCache as a live fresh response
        try {
          const localResult = compactOutgoingPayload(action, executeLocalAction(action, bodyPayload.params || []));
          if (localResult !== undefined && localResult !== null) {
            return res.json(localResult);
          }
        } catch (localErr: any) {
          console.error(`[API PROXY Fallback] Local database error for ${action}:`, localErr.message);
        }

        if (action === 'api_getInitialData') {
          return res.json(compactOutgoingPayload(action, executeLocalAction('api_getInitialData', bodyPayload.params || [])));
        }
        return res.json([]);
      }

      // Write / Mutation / Upload path:
      clearApiReadCache();

      // 1. Validate & apply locally immediately (skip uploading if local business validation rejects, e.g. duplicate 8-Round)
      let localWriteResult: any = null;
      if (!isUploadAction) {
        try {
          localWriteResult = executeLocalAction(action, bodyPayload.params || []);
          if (localWriteResult && typeof localWriteResult === 'object' && localWriteResult.success === false) {
            return res.json(localWriteResult);
          }
        } catch (e: any) {
          console.warn(`[LOCAL WRITE] Write notice for ${action}:`, e.message);
        }
      }

      // 2. Await live Google Apps Script / Drive execution BEFORE returning so follow-up reads see the committed write!
      let writeUrls: string[] = [];
      if (isUploadAction) {
        writeUrls.push(USER_DRIVE_URL);
        let driveUrl = null;
        try {
          if (fs.existsSync(CONFIG_DRIVE_FILE)) {
            driveUrl = fs.readFileSync(CONFIG_DRIVE_FILE, 'utf8').trim();
          }
        } catch (e) {}
        if (!driveUrl && fsConfig && fsConfig.gasDriveUrl) {
          driveUrl = fsConfig.gasDriveUrl;
        }
        if (driveUrl && !writeUrls.includes(driveUrl)) {
          writeUrls.push(driveUrl);
        }
      } else {
        writeUrls = [...candidateUrls];
      }

      const healthyWriteUrls = writeUrls.filter(isUrlHealthy);
      const urlsToTry = healthyWriteUrls.length > 0 ? healthyWriteUrls : writeUrls;
      const isUserWrite = action === 'api_updateUser' || action === 'api_saveUser';
      const targetUserCode = String(bodyPayload.params?.[0]?.userCode || '').trim().toUpperCase();

      const executeRemoteWrite = async () => {
        let syncedToSheet = false;
        let rejectedBySheet = false;
        let rejectionError = '';
        let parsedRemoteRes: any = null;

        for (const targetUrl of urlsToTry) {
          try {
            const controller = new AbortController();
            const timeoutDuration = isUploadAction ? 60000 : 25000;
            const timeoutId = setTimeout(() => controller.abort(), timeoutDuration);
            const response = await fetch(targetUrl, {
              method: "POST",
              body: JSON.stringify(bodyPayload),
              headers: { "Content-Type": "application/json" },
              redirect: 'follow',
              signal: controller.signal as any
            });
            clearTimeout(timeoutId);

            const text = await response.text();
            if (text.trim().startsWith("<") || text.includes("Page not found") || text.includes("Sorry, unable to open")) {
              markUrlHealth(targetUrl, false, "HTML 404 response");
              continue;
            }

            if (response.ok) {
              try {
                const parsedRes = JSON.parse(text);
                if (parsedRes && parsedRes.success === false) {
                  rejectedBySheet = true;
                  rejectionError = parsedRes.error || 'Operation rejected by Google Sheets.';
                  parsedRemoteRes = parsedRes;
                  console.warn(`[SHEET SYNC] Action "${action}" rejected by Google Sheet:`, rejectionError);
                  break;
                }
                parsedRemoteRes = parsedRes;
                syncedToSheet = true;
                markUrlHealth(targetUrl, true);
                console.log(`[SHEET SYNC SUCCESS] Action "${action}" committed to Google Sheet.`);
                break;
              } catch (pe) {
                markUrlHealth(targetUrl, false, "Invalid JSON");
              }
            } else {
              markUrlHealth(targetUrl, false, `HTTP ${response.status}`);
            }
          } catch (err: any) {
            console.warn(`[SHEET SYNC ERROR] Action "${action}" failed on ${targetUrl}:`, err.message);
            markUrlHealth(targetUrl, false, err.message);
          }
        }

        if (isUserWrite && targetUserCode) {
          const existingPending = pendingServerUserWrites.get(targetUserCode);
          if (existingPending) {
            existingPending.inFlight = false;
            if (syncedToSheet) {
              existingPending.updatedAt = Date.now();
            }
          }
        }

        return { syncedToSheet, rejectedBySheet, rejectionError, parsedRemoteRes };
      };

      const writeOutcome = isUserWrite
        ? await (serverUserWriteChain = serverUserWriteChain.catch(() => {}).then(executeRemoteWrite) as any)
        : await executeRemoteWrite();

      clearApiReadCache();

      if (writeOutcome?.rejectedBySheet) {
        return res.json({
          success: false,
          error: writeOutcome.rejectionError || 'Rejected by Google Sheets.'
        });
      }

      if (writeOutcome?.syncedToSheet) {
        if (isUploadAction && writeOutcome.parsedRemoteRes) {
          return res.json(writeOutcome.parsedRemoteRes);
        }
        return res.json({
          success: true,
          ...(localWriteResult && typeof localWriteResult === 'object' ? localWriteResult : {}),
          ...(writeOutcome.parsedRemoteRes && typeof writeOutcome.parsedRemoteRes === 'object' ? writeOutcome.parsedRemoteRes : {})
        });
      }

      // If Google Sheets was unreachable, record local pending ID so subsequent live syncs don't overwrite the unsaved item before retry
      try {
        const savedId = (localWriteResult && localWriteResult.id) || bodyPayload.params?.[0]?.id || bodyPayload.params?.[0]?.workorderNumber;
        const pendingColMap: Record<string, string> = {
          api_saveWorkorder: 'workorders',
          api_updateWorkorder: 'workorders',
          api_saveMATERIALREPORT: 'material_reports',
          api_saveMaterialReport: 'material_reports',
          api_saveCUTTINGQUALITY: 'cutting_reports',
          api_saveCuttingReport: 'cutting_reports',
          api_saveSEWINGDEFECT: 'sewing_reports',
          api_saveInlineReport: 'sewing_reports',
          api_save8ROUNDSYSTEM: 'sewing_reports',
          api_update8ROUNDSYSTEM: 'sewing_reports',
          api_saveENDLINEQUALITY: 'endline_reports',
          api_saveEndlineReport: 'endline_reports',
          api_saveAQLREPORT: 'aql_reports',
          api_saveFINALAUDIT: 'final_reports',
          api_saveREWORK: 'rework_reports',
          api_saveReworkReport: 'rework_reports',
          api_saveREPORTS_SOP: 'reports_sop',
          api_saveCustomerComplaint: 'customer_complaints'
        };
        const colKey = pendingColMap[action];
        if (colKey && savedId) {
          const curDb = readLocalDb();
          curDb._pending_ids = curDb._pending_ids || {};
          curDb._pending_ids[colKey] = curDb._pending_ids[colKey] || [];
          const idStr = String(savedId).trim();
          if (!curDb._pending_ids[colKey].includes(idStr)) {
            curDb._pending_ids[colKey].push(idStr);
            writeLocalDb(curDb);
          }
        }
      } catch (pErr) {}

      // Fallback for uploads or offline writes
      if (localWriteResult !== null && localWriteResult !== undefined) {
        return res.json({ success: true, offline: true, ...localWriteResult });
      }
      if (isUploadAction) {
        try {
          const uploadFallback = executeLocalAction(action, bodyPayload.params || []);
          if (uploadFallback !== undefined) return res.json(uploadFallback);
        } catch (uErr: any) {
          return res.status(500).json({ success: false, error: uErr.message });
        }
      }
      return res.json({ success: true, offline: true });

    } catch (error: any) {
      console.error("[API PROXY] Request Execution Failed:", error.message);
      res.status(500).json({ 
        success: false, 
        error: error.name === 'AbortError' ? "Request Timed Out (GAS limit)" : "Failed to communicate with Google Sheets.",
        details: error.message 
      });
    }
  });

  async function dynamicGetZoneMappings(gasUrl: string, spreadsheetId: string): Promise<any[]> {
    const payload = {
      action: "api_getDataBySheet",
      params: ["ZONE"],
      spreadsheetId
    };
    const response = await fetch(gasUrl, {
      method: "POST",
      body: JSON.stringify(payload),
      headers: { "Content-Type": "application/json" }
    });
    if (!response.ok) {
      throw new Error(`Failed to fetch ZONE sheet: HTTP ${response.status}`);
    }
    const text = await response.text();
    const parsed = JSON.parse(text);
    if (parsed && parsed.success === false) {
      throw new Error(parsed.error || "Remote GAS returned success=false");
    }
    const zoneRows = Array.isArray(parsed) ? parsed : (parsed && parsed.success !== false ? (parsed.data || []) : []);
    
    const result: any[] = [];
    
    // Build a dictionary of ZMAP-ID -> Human Name
    const zoneIdToNameMap = new Map<string, string>();
    for (const row of zoneRows) {
      const z = String(row.zone || '').trim().toUpperCase();
      const id = String(row.id || '').trim().toUpperCase();
      if (z.startsWith('ZMAP-') && id && !id.startsWith('ZMAP-')) {
        zoneIdToNameMap.set(z, id);
      } else if (id.startsWith('ZMAP-') && z && !z.startsWith('ZMAP-')) {
        zoneIdToNameMap.set(id, z);
      }
    }

    // Find unique units in ZONE
    const uniqueUnits = Array.from(new Set(
      zoneRows
        .map((row: any) => String(row.unit || '').trim().toUpperCase())
        .filter(Boolean)
    )) as string[];

    // Fetch all unit sheets in parallel
    const unitWorkersMap = new Map<string, any[]>();
    await Promise.all(uniqueUnits.map(async (unitName) => {
      try {
        const uPayload = {
          action: "api_getDataBySheet",
          params: [unitName],
          spreadsheetId
        };
        const uResponse = await fetch(gasUrl, {
          method: "POST",
          body: JSON.stringify(uPayload),
          headers: { "Content-Type": "application/json" }
        });
        if (uResponse.ok) {
          const uText = await uResponse.text();
          const uParsed = JSON.parse(uText);
          const rows = Array.isArray(uParsed) ? uParsed : (uParsed && uParsed.success !== false ? (uParsed.data || []) : []);
          unitWorkersMap.set(unitName, rows);
        }
      } catch (err: any) {
        console.warn(`[DYNAMIC PROXY] Failed to fetch unit sheet ${unitName}:`, err.message);
      }
    }));

    for (const row of zoneRows) {
      const unitName = String(row.unit || '').trim().toUpperCase();
      let zoneName = String(row.zone || '').trim().toUpperCase();
      let idValue = String(row.id || '').trim();

      if (zoneName.startsWith('ZMAP-')) {
        const mapped = zoneIdToNameMap.get(zoneName);
        if (mapped) {
          zoneName = mapped;
        }
      }

      if (!zoneName || zoneName.startsWith('ZMAP-')) continue;

      if (unitName) {
        const workerRows = unitWorkersMap.get(unitName);
        if (workerRows && workerRows.length > 0) {
          let hasWorker = false;
          for (const wRow of workerRows) {
            const workerName = String(wRow.worker || '').trim().toUpperCase();
            if (!workerName) continue;
            hasWorker = true;
            const wId = wRow.id || ('zmap-' + Math.floor(Math.random() * 10000000));
            result.push({
              id: wId,
              zone: zoneName,
              unit: unitName,
              worker: workerName,
              timestamp: wRow.timestamp || new Date().toISOString()
            });
          }
          if (!hasWorker) {
            result.push({
              id: idValue || row.id || ('zmap-' + Math.floor(Math.random() * 10000000)),
              zone: zoneName,
              unit: unitName,
              worker: '',
              timestamp: row.timestamp || new Date().toISOString()
            });
          }
        } else {
          result.push({
            id: idValue || row.id || ('zmap-' + Math.floor(Math.random() * 10000000)),
            zone: zoneName,
            unit: unitName,
            worker: '',
            timestamp: row.timestamp || new Date().toISOString()
          });
        }
      } else {
        result.push({
          id: idValue || row.id || ('zmap-' + Math.floor(Math.random() * 10000000)),
          zone: zoneName,
          unit: '',
          worker: '',
          timestamp: row.timestamp || new Date().toISOString()
        });
      }
    }

    return result;
  }

  async function dynamicSaveZoneMapping(gasUrl: string, spreadsheetId: string, record: any): Promise<any> {
    if (!record.id) {
      record.id = 'zmap-' + Math.floor(Math.random() * 10000000);
    }
    if (!record.timestamp) {
      record.timestamp = new Date().toISOString();
    }

    const zone = String(record.zone || '').trim().toUpperCase();
    const unit = String(record.unit || '').trim().toUpperCase();
    const worker = String(record.worker || '').trim().toUpperCase();

    if (worker) {
      if (!unit) {
        return { success: false, error: "Unit is required to save a worker." };
      }
      const payload = {
        action: "api_saveDataBySheet",
        params: [unit, { id: record.id, worker: worker, timestamp: record.timestamp }],
        spreadsheetId
      };
      const response = await fetch(gasUrl, {
        method: "POST",
        body: JSON.stringify(payload),
        headers: { "Content-Type": "application/json" }
      });
      const parsed = await response.json();
      return parsed;
    }

    if (unit) {
      if (!zone) {
        return { success: false, error: "Zone is required to save a unit." };
      }
      const payload = {
        action: "api_saveDataBySheet",
        params: ["ZONE", { id: record.id, zone: zone, unit: unit, timestamp: record.timestamp }],
        spreadsheetId
      };
      const response = await fetch(gasUrl, {
        method: "POST",
        body: JSON.stringify(payload),
        headers: { "Content-Type": "application/json" }
      });
      const parsed = await response.json();
      return parsed;
    }

    if (zone) {
      const payload = {
        action: "api_saveDataBySheet",
        params: ["ZONE", { id: record.id, zone: zone, unit: '', timestamp: record.timestamp }],
        spreadsheetId
      };
      const response = await fetch(gasUrl, {
        method: "POST",
        body: JSON.stringify(payload),
        headers: { "Content-Type": "application/json" }
      });
      const parsed = await response.json();
      return parsed;
    }

    return { success: false, error: "Invalid record format" };
  }

  async function dynamicDeleteZoneMapping(gasUrl: string, spreadsheetId: string, param: any): Promise<any> {
    let targetIdStr = "";
    let targetZone = "";
    let targetUnit = "";
    let targetWorker = "";

    if (param && typeof param === 'object') {
      targetIdStr = String(param.id || '').trim();
      targetZone = String(param.zone || '').trim().toUpperCase();
      targetUnit = String(param.unit || '').trim().toUpperCase();
      targetWorker = String(param.worker || '').trim().toUpperCase();
    } else {
      targetIdStr = String(param || '').trim();
    }

    if (targetWorker && targetUnit) {
      const payload = {
        action: "api_deleteDataBySheet",
        params: [targetUnit, targetIdStr],
        spreadsheetId
      };
      const response = await fetch(gasUrl, {
        method: "POST",
        body: JSON.stringify(payload),
        headers: { "Content-Type": "application/json" }
      });
      return await response.json();
    }

    if (targetUnit && !targetWorker) {
      const payload = {
        action: "api_deleteDataBySheet",
        params: ["ZONE", targetIdStr],
        spreadsheetId
      };
      const response = await fetch(gasUrl, {
        method: "POST",
        body: JSON.stringify(payload),
        headers: { "Content-Type": "application/json" }
      });
      return await response.json();
    }

    if (targetZone && !targetUnit && !targetWorker) {
      // Fetch zone sheet to delete all matching rows
      const getPayload = {
        action: "api_getDataBySheet",
        params: ["ZONE"],
        spreadsheetId
      };
      const response = await fetch(gasUrl, {
        method: "POST",
        body: JSON.stringify(getPayload),
        headers: { "Content-Type": "application/json" }
      });
      if (response.ok) {
        const parsed = await response.json();
        const zoneRows = Array.isArray(parsed) ? parsed : (parsed && parsed.success !== false ? (parsed.data || []) : []);
        const toDelete = zoneRows.filter((r: any) => {
          if (targetIdStr && String(r.id || '').trim() === targetIdStr) return true;
          if (String(r.zone || '').trim().toUpperCase() === targetZone) return true;
          return false;
        });
        for (const row of toDelete) {
          if (row.id) {
            await fetch(gasUrl, {
              method: "POST",
              body: JSON.stringify({
                action: "api_deleteDataBySheet",
                params: ["ZONE", row.id],
                spreadsheetId
              }),
              headers: { "Content-Type": "application/json" }
            });
          }
        }
        return { success: true };
      }
    }

    if (targetIdStr) {
      const payload = {
        action: "api_deleteDataBySheet",
        params: ["ZONE", targetIdStr],
        spreadsheetId
      };
      const response = await fetch(gasUrl, {
        method: "POST",
        body: JSON.stringify(payload),
        headers: { "Content-Type": "application/json" }
      });
      return await response.json();
    }

    return { success: false, error: "Invalid record format" };
  }

  // Blossom AI Predictor and Analysis route - Comprehensive B1 through B10 Analysis
  app.post("/api/blossom-analyse", async (req, res) => {
    try {
      const { 
        materialData = [], 
        cuttingData = [], 
        inlineData = [], 
        endlineData = [], 
        aqlData = [], 
        finalAuditData = [],
        usersData = [],
        workordersData = [],
        sopData = [],
        customerComplaintData = [],
        // Submodule alias mappings
        b1_material = [],
        b2_cutting = [],
        b3_inline = [],
        b4_endline = [],
        b5_aql = [],
        b6_finalAudit = [],
        b7_users = [],
        b8_workorders = [],
        b9_sop = [],
        b10_customerComplaints = [],
        users = [],
        workorders = [],
        customerComplaints = [],
        zone = "ALL"
      } = req.body;

      // Normalize all 10 B modules
      const b1 = (b1_material.length > 0 ? b1_material : materialData) || [];
      const b2 = (b2_cutting.length > 0 ? b2_cutting : cuttingData) || [];
      const b3 = (b3_inline.length > 0 ? b3_inline : inlineData) || [];
      const b4 = (b4_endline.length > 0 ? b4_endline : endlineData) || [];
      const b5 = (b5_aql.length > 0 ? b5_aql : aqlData) || [];
      const b6 = (b6_finalAudit.length > 0 ? b6_finalAudit : finalAuditData) || [];
      const b7 = (b7_users.length > 0 ? b7_users : (usersData.length > 0 ? usersData : users)) || [];
      const b8 = (b8_workorders.length > 0 ? b8_workorders : (workordersData.length > 0 ? workordersData : workorders)) || [];
      const b9 = (b9_sop.length > 0 ? b9_sop : sopData) || [];
      const b10 = (b10_customerComplaints.length > 0 ? b10_customerComplaints : (customerComplaintData.length > 0 ? customerComplaintData : customerComplaints)) || [];

      // Calculate empirical metrics for each of the 10 modules
      // B1: Material
      let b1Checked = 0, b1Defects = 0;
      b1.forEach((log: any) => {
        b1Checked += Number(log.checkedQuantity || log.rollLength || log.quantity || 100);
        if (Array.isArray(log.items)) {
          log.items.forEach((it: any) => b1Defects += Number(it.rejectedQuantity || it.failQty || 0));
        } else {
          b1Defects += Number(log.rejectedQuantity || log.failQty || 0);
        }
      });
      const b1Rate = b1Checked > 0 ? ((b1Defects / b1Checked) * 100).toFixed(2) + "% Defect" : "0% Defect";
      const b1Score = Math.max(60, Math.min(99, Math.round(98 - (b1Defects / (b1Checked || 1)) * 120)));
      const b1Status = b1Score >= 90 ? "OPTIMAL" : b1Score >= 75 ? "STABLE" : b1Score >= 60 ? "WARNING" : "CRITICAL";

      // B2: Cutting
      let b2Checked = 0, b2Defects = 0;
      b2.forEach((log: any) => {
        b2Checked += Number(log.totalPcsCut || log.tableCheckedQty || log.checkedQty || 100);
        b2Defects += Number(log.reworkQty || 0) + Number(log.rejectedQty || 0) + Number(log.failQty || 0);
      });
      const b2Rate = b2Checked > 0 ? ((b2Defects / b2Checked) * 100).toFixed(2) + "% Reject/Rework" : "0% Defect";
      const b2Score = Math.max(60, Math.min(99, Math.round(97 - (b2Defects / (b2Checked || 1)) * 150)));
      const b2Status = b2Score >= 90 ? "OPTIMAL" : b2Score >= 75 ? "STABLE" : b2Score >= 60 ? "WARNING" : "CRITICAL";

      // B3: Inline
      let b3Checked = 0, b3Defects = 0;
      b3.forEach((log: any) => {
        b3Checked += Number(log.pcsChecked || log.checkedQty || 50);
        b3Defects += Number(log.complaintPcs || log.failQty || 0);
      });
      const b3Rate = b3Checked > 0 ? ((b3Defects / b3Checked) * 100).toFixed(2) + "% Deviation" : "0% Deviation";
      const b3Score = Math.max(55, Math.min(99, Math.round(96 - (b3Defects / (b3Checked || 1)) * 130)));
      const b3Status = b3Score >= 90 ? "OPTIMAL" : b3Score >= 75 ? "STABLE" : b3Score >= 60 ? "WARNING" : "CRITICAL";

      // B4: Endline
      let b4Checked = 0, b4Defects = 0;
      b4.forEach((log: any) => {
        b4Checked += Number(log.checkedQty || log.pcsChecked || 80);
        b4Defects += Number(log.reworkQty || 0) + Number(log.failQty || 0) + Number(log.rework || 0);
      });
      const b4Rate = b4Checked > 0 ? ((1 - b4Defects / (b4Checked || 1)) * 100).toFixed(1) + "% FTT" : "100% FTT";
      const b4Score = Math.max(50, Math.min(99, Math.round(95 - (b4Defects / (b4Checked || 1)) * 100)));
      const b4Status = b4Score >= 90 ? "OPTIMAL" : b4Score >= 75 ? "STABLE" : b4Score >= 60 ? "WARNING" : "CRITICAL";

      // B5: AQL
      let b5Lots = b5.length, b5Fails = 0, b5DefectPcs = 0;
      b5.forEach((log: any) => {
        b5DefectPcs += Number(log.failedPieces || log.failedPcs || log.failQty || 0);
        const st = String(log.status || log.auditStatus || '').toUpperCase();
        if (st === 'FAIL') b5Fails++;
      });
      const b5Rate = b5Lots > 0 ? (((b5Lots - b5Fails) / b5Lots) * 100).toFixed(1) + "% Pass" : "100% Pass";
      const b5Score = Math.max(50, Math.min(99, Math.round(98 - b5Fails * 12)));
      const b5Status = b5Fails > 0 ? (b5Fails > 2 ? "CRITICAL" : "WARNING") : (b5Lots > 0 ? "OPTIMAL" : "STABLE");

      // B6: Final Audit
      let b6Audits = b6.length, b6Rejects = 0;
      b6.forEach((log: any) => {
        b6Rejects += Number(log.rejected || log.rejectedQty || log.failQty || 0);
      });
      const b6Rate = b6Audits > 0 ? (((b6Audits - (b6Rejects > 0 ? 1 : 0)) / b6Audits) * 100).toFixed(1) + "% Acceptance" : "100% Release";
      const b6Score = Math.max(55, Math.min(99, Math.round(97 - b6Rejects * 8)));
      const b6Status = b6Rejects > 0 ? "WARNING" : "OPTIMAL";

      // B7: Workorders (formerly B8)
      const b8Total = b8.length;
      const b8Active = b8.filter((w: any) => !w.status || String(w.status).toUpperCase() !== 'CLOSED').length;
      let b8TotalQty = 0;
      b8.forEach((w: any) => b8TotalQty += Number(w.orderQty || w.quantity || 0));
      const b8Score = b8Total > 0 ? 94 : 85;
      const b8Status = b8Active > 0 ? "OPTIMAL" : "STABLE";

      // B8: SOP & Documents (formerly B9)
      const b9Total = b9.length;
      const b9Score = b9Total >= 3 ? 98 : b9Total > 0 ? 90 : 78;
      const b9Status = b9Total > 0 ? "OPTIMAL" : "WARNING";

      // B9: Customer Complaints (formerly B10)
      const b10Total = b10.length;
      let b10Pieces = 0;
      b10.forEach((c: any) => b10Pieces += Number(c.pcsCount || c.pcs || 1));
      const b10Score = b10Total === 0 ? 98 : Math.max(45, 95 - b10Total * 10 - Math.min(25, b10Pieces * 2));
      const b10Status = b10Total === 0 ? "OPTIMAL" : b10Total > 2 ? "CRITICAL" : "WARNING";

      // Holistic overall score calculated across all 9 modules (B1 through B9)
      const overallScore = Math.round(
        (b1Score * 0.10) +
        (b2Score * 0.10) +
        (b3Score * 0.15) +
        (b4Score * 0.15) +
        (b5Score * 0.15) +
        (b6Score * 0.10) +
        (b8Score * 0.10) +
        (b9Score * 0.05) +
        (b10Score * 0.10)
      );

      const qualityVerdict = overallScore >= 90 
        ? "OPTIMAL MANUFACTURING QUALITY" 
        : overallScore >= 75 
        ? "STABLE - CONTROLLED REWORK LEVEL" 
        : overallScore >= 60 
        ? "DRIFT WARNING - PROCESS INTERVENTION REQUIRED" 
        : "CRITICAL ALERT - MULTI-MODULE STOPPAGE RISK";

      // Fallback builder with complete 9-module coverage
      const getFallbackProposal = () => {
        return {
          aiGenerated: false,
          score: overallScore,
          overallScore,
          qualityVerdict,
          summary: `Blossom AI completed industrial diagnostic auditing across all 9 operational modules (B1 through B9) for ${zone === 'ALL' ? 'Global Production' : `Zone ${zone}`}. Total quality records tracked: ${b1.length + b2.length + b3.length + b4.length + b5.length + b6.length + b8.length + b9.length + b10.length}. Active quality health profile indexes at ${overallScore}/100 with ${b5Fails > 0 ? `${b5Fails} AQL lot failures` : 'stable AQL batching'} and ${b10Total > 0 ? `${b10Total} registered customer complaints (${b10Pieces} pcs)` : 'zero customer returns'}.`,
          moduleBreakdown: [
            {
              moduleId: "B1",
              name: "Material Report",
              status: b1Status,
              score: b1Score,
              totalRecords: b1.length,
              defectCount: b1Defects,
              rate: b1Rate,
              keyFindings: b1.length > 0 ? `Evaluated ${b1.length} material logs with ${b1Defects} rejected fabric/trim units.` : "Standard fabric intake logging active; shrinkage and elasticity within baseline.",
              actionRequired: b1Defects > 0 ? "Execute 4-point fabric inspection and request supplier shade delta verification." : "Maintain routine roll-by-roll elastane tension testing."
            },
            {
              moduleId: "B2",
              name: "Cutting Report",
              status: b2Status,
              score: b2Score,
              totalRecords: b2.length,
              defectCount: b2Defects,
              rate: b2Rate,
              keyFindings: b2.length > 0 ? `Registered ${b2.length} cutting audits. ${b2Defects} panels rejected or marked for recut.` : "Cutting table accuracy consistent; marker efficiency running at target.",
              actionRequired: b2Defects > 0 ? "Re-align laser cutters and check rotary blade sharpness to avoid jagged fraying." : "Routine pattern notch alignment verification on daily changeovers."
            },
            {
              moduleId: "B3",
              name: "Inline Report",
              status: b3Status,
              score: b3Score,
              totalRecords: b3.length,
              defectCount: b3Defects,
              rate: b3Rate,
              keyFindings: `Hourly inline audits registered ${b3.length} inspection rounds with ${b3Defects} defective stitch pieces detected early.`,
              actionRequired: b3Defects > 0 ? "Focus technician attention on needle thread tensions and feed-dog calibration." : "Preserve 8-round hourly inspection frequency across all active sewing lines."
            },
            {
              moduleId: "B4",
              name: "Endline Report",
              status: b4Status,
              score: b4Score,
              totalRecords: b4.length,
              defectCount: b4Defects,
              rate: b4Rate,
              keyFindings: `100% endline checkpoints processed ${b4.length} batches; recorded ${b4Defects} rework items.`,
              actionRequired: b4Defects > 0 ? "Isolate recurring operator defects (e.g. cup attachment slip) for station-side retraining." : "Maintain 100% final garment check prior to transfer to finishing."
            },
            {
              moduleId: "B5",
              name: "AQL Report",
              status: b5Status,
              score: b5Score,
              totalRecords: b5Lots,
              defectCount: b5DefectPcs,
              rate: b5Rate,
              keyFindings: b5Lots > 0 ? `${b5Lots} random sampling lots audited; ${b5Fails} lots failed standard acceptance sampling.` : "AQL batch gatekeeping operating on standard sampling schedules.",
              actionRequired: b5Fails > 0 ? "Initiate 100% quarantine sorting on failed lots prior to packaging release." : "Preserve AQL 2.5 major / 4.0 minor inspection parameters."
            },
            {
              moduleId: "B6",
              name: "Final Audit Report",
              status: b6Status,
              score: b6Score,
              totalRecords: b6Audits,
              defectCount: b6Rejects,
              rate: b6Rate,
              keyFindings: `Pre-shipment audit logs track ${b6Audits} releases with ${b6Rejects} carton/packaging infractions.`,
              actionRequired: b6Rejects > 0 ? "Cross-verify carton barcode label barcodes and polybag hanger tags." : "Continue standard pre-dispatch carton drop and seal testing."
            },
            {
              moduleId: "B7",
              name: "Workorder Data",
              status: b8Status,
              score: b8Score,
              totalRecords: b8Total,
              defectCount: 0,
              rate: `${b8Active} Active Batches`,
              keyFindings: `Tracking ${b8Total} workorders across factory lines; ${b8Active} active lots represent ${b8TotalQty.toLocaleString()} planned garments.`,
              actionRequired: "Sync production milestone completion with physical QC tally to eliminate inventory drift."
            },
            {
              moduleId: "B8",
              name: "SOP & Audit Documents",
              status: b9Status,
              score: b9Score,
              totalRecords: b9Total,
              defectCount: 0,
              rate: `${b9Total} Active SOPs`,
              keyFindings: `${b9Total} validated quality procedures and compliance audit protocols on file.`,
              actionRequired: b9Total === 0 ? "Upload foundational bra & panty sewing SOPs and buyer compliance criteria." : "Verify annual revision cycles on technical construction sheets."
            },
            {
              moduleId: "B9",
              name: "Customer Complaint Report",
              status: b10Status,
              score: b10Score,
              totalRecords: b10Total,
              defectCount: b10Pieces,
              rate: b10Total > 0 ? `${b10Pieces} Affected Pcs` : "Zero Complaints",
              keyFindings: b10Total > 0 ? `Registered ${b10Total} external buyer complaints involving ${b10Pieces} garments.` : "Flawless external quality record: zero post-market client complaints.",
              actionRequired: b10Total > 0 ? "Execute formal 8D CAPA report and implement poke-yoke fixture on reported seam." : "Maintain customer feedback monitoring loop."
            }
          ],
          recommendations: [
            {
              title: "Cross-Module Inline & Endline Needle Tension Calibration",
              priority: b3Defects > 5 || b4Defects > 10 ? "HIGH" : "MEDIUM",
              description: "Coordinate B3 (Inline) hourly findings with B4 (Endline) reject records. Fine-tune double-needle lockstitch tension to eliminate recurring skipped stitches and seam grins."
            },
            {
              title: "AQL Batch Quarantine & 100% Sorting Gate",
              priority: b5Fails > 0 ? "HIGH" : "LOW",
              description: b5Fails > 0 ? `B5 reports record ${b5Fails} failed lots. Do not release lots to packaging without signed QA manager approval.` : "Maintain standard AQL 2.5 random audit verification on finished workorders."
            },
            {
              title: "Customer Complaint CAPA Implementation (B10)",
              priority: b10Total > 0 ? "HIGH" : "LOW",
              description: b10Total > 0 ? `Address root causes for registered customer complaints immediately. Update B9 SOP documentation to prevent recurrence.` : "Maintain proactive packaging and labeling checks in B6 Final Audit."
            },
            {
              title: "Material Receiving Verification & Supplier Quality (B1)",
              priority: b1Defects > 0 ? "MEDIUM" : "LOW",
              description: "Enforce pre-production 4-point inspection on all incoming elastane roll goods to detect stretch variation before spreading in B2 Cutting."
            }
          ],
          identifiedProblems: [
            {
              Area: "B3/B4 Sewing Lines",
              issue: b3Defects > 0 ? "Stitching tension and thread breakage deviations" : "Minor seam alignment variance",
              Module: "B3 - Inline Quality",
              impact: "Downstream rework burden at 100% endline inspection checkpoint",
              status: b3Defects > 10 ? "Critical" : "Warning"
            },
            {
              Area: "B5 AQL Audit Gate",
              issue: b5Fails > 0 ? `${b5Fails} sampling lot(s) exceeded rejectable quality limit` : "Sample lot size tracking",
              Module: "B5 - AQL Inspection",
              impact: "Potential delivery delay if 100% sorting is enforced",
              status: b5Fails > 0 ? "Critical" : "Open"
            },
            {
              Area: "B10 Customer Satisfaction",
              issue: b10Total > 0 ? `${b10Total} external complaints pending full CAPA closure` : "No external defects logged",
              Module: "B10 - Customer Complaints",
              impact: b10Total > 0 ? "Risk to client scorecard and future purchase orders" : "Optimal brand reputation",
              status: b10Total > 0 ? "Critical" : "Open"
            },
            {
              Area: "B1 Material Receiving",
              issue: b1Defects > 0 ? "Raw material fabric/trim reject count noted" : "Acceptable incoming roll tolerance",
              Module: "B1 - Material Inspection",
              impact: "Panel yield reduction during cutting layups",
              status: b1Defects > 0 ? "Warning" : "Open"
            }
          ],
          predictions: [
            {
              risk: "Downstream shipment hold risk from AQL lot failures",
              probability: b5Fails > 0 ? 80 : 25,
              timeline: "Within 24 to 48 hours",
              affectedModule: "B5 - AQL Inspection",
              indicator: `${b5Fails} failed lots in active AQL records`
            },
            {
              risk: "Seam slippage and measurement variance on stretch lace",
              probability: Math.max(30, Math.min(85, Math.round(b3Defects * 3 + 20))),
              timeline: "Next 3 production days",
              affectedModule: "B3 - Inline Quality",
              indicator: "Hourly inspection deviation trends in sewing"
            },
            {
              risk: "Cutting panel dimensional drift due to fabric relaxation",
              probability: b1Defects > 0 ? 55 : 30,
              timeline: "1 week horizon",
              affectedModule: "B2 - Cutting Quality",
              indicator: "Material roll elasticity variances in B1"
            }
          ],
          capaMatrix: {
            immediate24h: [
              "Calibrate sewing needle thread tension on high-defect inline machines.",
              b5Fails > 0 ? "Quarantine failed AQL lots and mobilize 100% sorting team." : "Perform random cross-check on endline defect bins.",
              b10Total > 0 ? "Review active customer complaint samples with line supervisors." : "Audit cutting table bundle numbering accuracy."
            ],
            shortTerm7d: [
              "Conduct operator posture and seam alignment refresher training for high-rework operations.",
              "Review supplier fabric stretch test certificates prior to bulk roll layups.",
              "Update technical specifications in B9 SOP library for any modified seams."
            ],
            longTerm30d: [
              "Implement automated needle replacement schedules to eliminate needle cut defects.",
              "Deploy continuous statistical process control (SPC) charts across all zones.",
              "Conduct vendor quarterly quality reviews with B1 supplier defect scorecards."
            ]
          }
        };
      };

      const apiKey = process.env.GEMINI_API_KEY;

      if (!apiKey || apiKey.includes("PUT_YOUR_API_KEY") || apiKey.trim() === "") {
        console.log("[BLOSSOM AI] API key missing. Returning high-fidelity multi-module fallback.");
        return res.json(getFallbackProposal());
      }

      // Initialize GenAI client with official SDK guidelines
      const ai = new GoogleGenAI({
        apiKey: apiKey,
        httpOptions: {
          headers: {
            'User-Agent': 'aistudio-build'
          }
        }
      });

      // Sample snippet of recent records across all 9 modules
      const sliceLog = (arr: any[]) => Array.isArray(arr) ? arr.slice(-10) : [];
      const cleanData = {
        B1_Material: sliceLog(b1),
        B2_Cutting: sliceLog(b2),
        B3_Inline: sliceLog(b3),
        B4_Endline: sliceLog(b4),
        B5_AQL: sliceLog(b5),
        B6_FinalAudit: sliceLog(b6),
        B7_Workorders: sliceLog(b8).map((w: any) => ({ wo: w.workorderNumber, style: w.style, qty: w.orderQty, status: w.status })),
        B8_SOP_Documents: sliceLog(b9).map((s: any) => ({ title: s.title, type: s.sopType, category: s.category })),
        B9_CustomerComplaints: sliceLog(b10)
      };

      const prompt = `
      You are Blossom AI, the chief industrial QA intelligence system for intimate apparel, bra, and panty manufacturing.
      Analyze the entire quality operation spanning ALL 9 MODULES (B1 through B9):

      ================ FACTORY LEDGER SUMMARY ================
      - [B1] Material Inspection: ${b1.length} records, ${b1Checked} units checked, ${b1Defects} rejected (${b1Rate})
      - [B2] Cutting Quality: ${b2.length} records, ${b2Checked} pcs checked, ${b2Defects} rework/rejects (${b2Rate})
      - [B3] Inline Quality: ${b3.length} rounds, ${b3Checked} pcs inspected, ${b3Defects} complaints/defects (${b3Rate})
      - [B4] Endline Quality: ${b4.length} records, ${b4Checked} pcs checked, ${b4Defects} rework pieces (${b4Rate})
      - [B5] AQL Inspection: ${b5Lots} lots audited, ${b5Fails} failed lots, ${b5DefectPcs} defect pieces (${b5Rate})
      - [B6] Final Audit: ${b6Audits} pre-shipment checks, ${b6Rejects} carton/packing defects (${b6Rate})
      - [B7] Workorders Data: ${b8Total} workorders, ${b8Active} currently active, ${b8TotalQty.toLocaleString()} units planned
      - [B8] SOP & Audit Documents: ${b9Total} technical procedures and compliance documents active
      - [B9] Customer Complaints: ${b10Total} external complaints logged, ${b10Pieces} affected garments

      ================ RECENT RAW RECORD EXCERPTS ================
      ${JSON.stringify(cleanData, null, 2)}

      Tasks:
      1. Perform cross-module root-cause correlation (e.g., does fabric variance in B1 cause sizing defects in B4? Do high inline defects in B3 correspond to AQL lot failures in B5? Are customer complaints in B9 linked to missing B8 SOPs?).
      2. Provide a module-by-module audit for each of B1, B2, B3, B4, B5, B6, B7, B8, B9.
      3. Deliver high-precision CAPA recommendations with specific module tags.
      4. Forecast early warning risk predictions with probabilities and timelines.
      5. Formulate an actionable 24h / 7d / 30d CAPA matrix.

      Respond ONLY with valid JSON matching this schema:
      {
        "aiGenerated": true,
        "overallScore": 88,
        "qualityVerdict": "STABLE - CONTROLLED REWORK LEVEL",
        "summary": "Full multi-paragraph executive briefing analyzing the entire quality chain B1 to B9...",
        "moduleBreakdown": [
          {
            "moduleId": "B1",
            "name": "Material Report",
            "status": "OPTIMAL" | "STABLE" | "WARNING" | "CRITICAL",
            "score": 92,
            "totalRecords": ${b1.length},
            "defectCount": ${b1Defects},
            "rate": "${b1Rate}",
            "keyFindings": "Analytical insight for B1 based on the records",
            "actionRequired": "Specific preventive action for B1"
          },
          {
            "moduleId": "B2",
            "name": "Cutting Report",
            "status": "OPTIMAL" | "STABLE" | "WARNING" | "CRITICAL",
            "score": 90,
            "totalRecords": ${b2.length},
            "defectCount": ${b2Defects},
            "rate": "${b2Rate}",
            "keyFindings": "Analytical insight for B2",
            "actionRequired": "Specific preventive action for B2"
          },
          {
            "moduleId": "B3",
            "name": "Inline Report",
            "status": "OPTIMAL" | "STABLE" | "WARNING" | "CRITICAL",
            "score": 85,
            "totalRecords": ${b3.length},
            "defectCount": ${b3Defects},
            "rate": "${b3Rate}",
            "keyFindings": "Analytical insight for B3",
            "actionRequired": "Specific preventive action for B3"
          },
          {
            "moduleId": "B4",
            "name": "Endline Report",
            "status": "OPTIMAL" | "STABLE" | "WARNING" | "CRITICAL",
            "score": 86,
            "totalRecords": ${b4.length},
            "defectCount": ${b4Defects},
            "rate": "${b4Rate}",
            "keyFindings": "Analytical insight for B4",
            "actionRequired": "Specific preventive action for B4"
          },
          {
            "moduleId": "B5",
            "name": "AQL Report",
            "status": "OPTIMAL" | "STABLE" | "WARNING" | "CRITICAL",
            "score": 82,
            "totalRecords": ${b5Lots},
            "defectCount": ${b5DefectPcs},
            "rate": "${b5Rate}",
            "keyFindings": "Analytical insight for B5",
            "actionRequired": "Specific preventive action for B5"
          },
          {
            "moduleId": "B6",
            "name": "Final Audit Report",
            "status": "OPTIMAL" | "STABLE" | "WARNING" | "CRITICAL",
            "score": 94,
            "totalRecords": ${b6Audits},
            "defectCount": ${b6Rejects},
            "rate": "${b6Rate}",
            "keyFindings": "Analytical insight for B6",
            "actionRequired": "Specific preventive action for B6"
          },
          {
            "moduleId": "B7",
            "name": "Workorder Data",
            "status": "OPTIMAL" | "STABLE" | "WARNING" | "CRITICAL",
            "score": 92,
            "totalRecords": ${b8Total},
            "defectCount": 0,
            "rate": "${b8Active} Active Batches",
            "keyFindings": "Analytical insight for B7",
            "actionRequired": "Specific preventive action for B7"
          },
          {
            "moduleId": "B8",
            "name": "SOP & Audit Documents",
            "status": "OPTIMAL" | "STABLE" | "WARNING" | "CRITICAL",
            "score": 95,
            "totalRecords": ${b9Total},
            "defectCount": 0,
            "rate": "${b9Total} Active SOPs",
            "keyFindings": "Analytical insight for B8",
            "actionRequired": "Specific preventive action for B8"
          },
          {
            "moduleId": "B9",
            "name": "Customer Complaint Report",
            "status": "OPTIMAL" | "STABLE" | "WARNING" | "CRITICAL",
            "score": 88,
            "totalRecords": ${b10Total},
            "defectCount": ${b10Pieces},
            "rate": "${b10Total > 0 ? `${b10Pieces} Affected Pcs` : 'Zero Complaints'}",
            "keyFindings": "Analytical insight for B9",
            "actionRequired": "Specific preventive action for B9"
          }
        ],
        "recommendations": [
          {
            "title": "Clear action title",
            "priority": "HIGH" | "MEDIUM" | "LOW",
            "description": "Specific CAPA details explicitly referencing modules like [B3], [B4], [B10], etc."
          }
        ],
        "identifiedProblems": [
          {
            "Area": "Specific manufacturing line, station, or dock",
            "issue": "Detailed failure or defect description",
            "Module": "B1 - Material" | "B2 - Cutting" | "B3 - Inline" | "B4 - Endline" | "B5 - AQL" | "B6 - Final Audit" | "B7 - Inspectors" | "B8 - Workorders" | "B9 - SOPs" | "B10 - Customer Complaints",
            "impact": "Quantified risk or rework consequence",
            "status": "Critical" | "Warning" | "Open"
          }
        ],
        "predictions": [
          {
            "risk": "Specific potential failure name",
            "probability": 75,
            "timeline": "e.g. Next 48 hours / 1 week",
            "affectedModule": "B3 - Inline Quality",
            "indicator": "Trigger pattern in logs"
          }
        ],
        "capaMatrix": {
          "immediate24h": ["Action 1", "Action 2"],
          "shortTerm7d": ["Action 1", "Action 2"],
          "longTerm30d": ["Action 1", "Action 2"]
        }
      }
      `;

      function extractJSON(text: string): any {
        try {
          return JSON.parse(text);
        } catch (e) {
          const startIdx = text.indexOf('{');
          const endIdx = text.lastIndexOf('}');
          if (startIdx !== -1 && endIdx !== -1 && endIdx > startIdx) {
            const candidate = text.substring(startIdx, endIdx + 1);
            try {
              return JSON.parse(candidate);
            } catch (innerErr) {
              const cleaned = candidate
                .replace(/[\u0000-\u001F\u007F-\u009F]/g, "")
                .trim();
              return JSON.parse(cleaned);
            }
          }
          throw e;
        }
      }

      try {
        const response = await ai.models.generateContent({
          model: "gemini-3.8-flash",
          contents: prompt,
          config: {
            responseMimeType: "application/json"
          }
        });

        const textResponse = response.text || "";
        const parsed = extractJSON(textResponse);
        parsed.aiGenerated = true;
        parsed.score = Number(parsed.score || parsed.overallScore || overallScore || 85);
        parsed.overallScore = parsed.score;
        
        // Ensure moduleBreakdown contains all 10 items even if model shortened it
        if (!Array.isArray(parsed.moduleBreakdown) || parsed.moduleBreakdown.length < 10) {
          const fb = getFallbackProposal();
          parsed.moduleBreakdown = fb.moduleBreakdown;
        }
        if (!parsed.capaMatrix) {
          const fb = getFallbackProposal();
          parsed.capaMatrix = fb.capaMatrix;
        }

        return res.json(parsed);

      } catch (genAiError: any) {
        console.error("[BLOSSOM AI SERVICE ERROR]", genAiError);
        const fallback = getFallbackProposal();
        fallback.summary += ` (Note: Adaptive high-fidelity statistical engine active: ${genAiError.message || 'Standard load'})`;
        return res.json(fallback);
      }

    } catch (routeError: any) {
      console.error("[BLOSSOM ROUTE CRITICAL FAILURE]", routeError);
      return res.status(500).json({ success: false, error: routeError.message });
    }
  });

  // Health check
  app.get("/api/health", (req, res) => {
    res.json({ status: "ok" });
  });

  // Offline Upload Fallback & Local File Serving Node
  const uploadsDir = path.join(process.cwd(), "uploads");
  if (!fs.existsSync(uploadsDir)) {
    fs.mkdirSync(uploadsDir, { recursive: true });
  }
  app.use("/uploads", express.static(uploadsDir));

  app.post("/api/upload-offline", (req, res) => {
    try {
      const { fileName, base64Data, mimeType } = req.body;
      if (!fileName || !base64Data) {
        return res.status(400).json({ success: false, error: "Missing physical fileName or base64Data contents." });
      }
      
      const cleanBase64 = base64Data.replace(/^data:.*;base64,/, "");
      const buffer = Buffer.from(cleanBase64, "base64");
      
      const timestamp = Date.now();
      const safeName = `${timestamp}-${fileName.replace(/[^a-zA-Z0-9.-]/g, "_")}`;
      const filePath = path.join(uploadsDir, safeName);
      
      fs.writeFileSync(filePath, buffer);
      
      const relativeUrl = `/uploads/${safeName}`;
      console.log(`[LOCAL SAVER] PDF uploaded successfully. Saved locally to: ${filePath}`);
      
      return res.json({
        success: true,
        url: relativeUrl,
        name: safeName
      });
    } catch (e: any) {
      console.error("[LOCAL SAVER ERROR] Failed to save local file upload:", e);
      return res.status(500).json({ success: false, error: e.message || "Failed to save file on server chassis." });
    }
  });

  // Vite middleware for development
  if (process.env.NODE_ENV !== "production") {
    const { createServer: createViteServer } = await import("vite");
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), "dist");
    app.use(express.static(distPath));
    app.get("*", (req, res) => {
      res.sendFile(path.join(distPath, "index.html"));
    });
  }

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`Server running on http://localhost:${PORT}`);
    if (process.env.VITE_GAS_URL && !process.env.VITE_GAS_URL.includes("REPLACE_WITH")) {
      console.log("BASE CONFIG: Permanent VITE_GAS_URL detected in environment.");
    } else {
      console.log("BASE CONFIG: No permanent VITE_GAS_URL found. Relying on client-side setup.");
    }
  });
}

startServer();
