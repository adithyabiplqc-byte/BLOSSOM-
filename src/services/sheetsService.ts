import { getAccessToken } from './auth';

let cachedSpreadsheetMetadata: { id: string; timestamp: number; data: any } | null = null;
const sheetDataCache = new Map<string, { timestamp: number; data: any[] }>();
const SHEET_CACHE_TTL = 30000; // 30s read cache for instant multi-device responsiveness

const sheetHeadersCache = new Map<string, { headers: string[]; timestamp: number }>();
const HEADERS_CACHE_TTL = 300000; // 5 min header cache to avoid redundant row 1 queries

export function areSynonyms(h1: string, h2: string): boolean {
  if (!h1 || !h2) return false;
  const norm1 = h1.toString().toLowerCase().replace(/[^a-z0-9]/g, '');
  const norm2 = h2.toString().toLowerCase().replace(/[^a-z0-9]/g, '');
  if (norm1 === norm2) return true;

  const groups = [
    ['totalquantity', 'totalqty', 'totalquentity', 'receivedquantity', 'quantity', 'orderqty', 'totalaudited', 'qty'],
    ['checkedquantity', 'checkedqty', 'totalaudited', 'totalchecked', 'auditedqty', 'totalcheckedqty'],
    ['passedquantity', 'passquantity', 'passqty', 'passedqty', 'pass', 'passed', 'approvedqty', 'okqty', 'okquantity'],
    ['rejectedquantity', 'rejectquantity', 'failquantity', 'failqty', 'failedpieces', 'rejected', 'reject', 'failedqty'],
    ['materialtype', 'material_type', 'materialcategory', 'material_category', 'type', 'mat_type'],
    ['itemtype', 'item_type', 'itemcategory', 'item_category'],
    ['remarks', 'remark', 'notes', 'note', 'itemremarks', 'generalremarks', 'comments', 'comment'],
    ['style', 'stylename', 'style_name', 'styles', 'stylenames'],
    ['color', 'colour', 'colors', 'colours'],
    ['workordernumber', 'workorderno', 'workorderNumber', 'workorderNo', 'wo', 'wonum', 'wonumber'],
    ['unit', 'units'],
    ['line', 'lines'],
    ['size', 'sizes'],
    ['cupsize', 'cup', 'cups'],
    ['images', 'image', 'attachedimages', 'attachedimage', 'photos', 'photo', 'evidence', 'complaintimages', 'complaintphotos']
  ];

  for (const group of groups) {
    const hasNorm1 = group.includes(norm1);
    const hasNorm2 = group.includes(norm2);
    if (hasNorm1 && hasNorm2) return true;
  }
  return false;
}

export function resolveSynonymValue(header: string, record: any): any {
  if (!record) return "";
  const normHeader = header.toString().toLowerCase().replace(/[^a-z0-9]/g, '');
  
  const groups = [
    {
      canonical: 'totalquantity',
      synonyms: ['totalquantity', 'totalqty', 'totalquentity', 'receivedquantity', 'quantity', 'orderqty', 'totalaudited', 'qty']
    },
    {
      canonical: 'checkedquantity',
      synonyms: ['checkedquantity', 'checkedqty', 'totalaudited', 'totalchecked', 'auditedqty', 'totalcheckedqty']
    },
    {
      canonical: 'passquantity',
      synonyms: ['passedquantity', 'passquantity', 'passqty', 'passedqty', 'pass', 'passed', 'approvedqty', 'okqty', 'okquantity']
    },
    {
      canonical: 'rejectedquantity',
      synonyms: ['rejectedquantity', 'rejectquantity', 'failquantity', 'failqty', 'failedpieces', 'rejected', 'reject', 'failedqty']
    },
    {
      canonical: 'materialtype',
      synonyms: ['materialtype', 'material_type', 'materialcategory', 'material_category', 'type', 'mat_type']
    },
    {
      canonical: 'itemtype',
      synonyms: ['itemtype', 'item_type', 'itemcategory', 'item_category']
    },
    {
      canonical: 'location',
      synonyms: ['location']
    },
    {
      canonical: 'remarks',
      synonyms: ['remarks', 'remark', 'notes', 'note', 'itemremarks', 'generalremarks', 'comments', 'comment']
    },
    {
      canonical: 'worker',
      synonyms: ['worker', 'workername', 'operator', 'operatorname', 'workers', 'operators']
    },
    {
      canonical: 'machine',
      synonyms: ['machine', 'machineno', 'machinenumber', 'machines']
    },
    {
      canonical: 'round',
      synonyms: ['round', 'roundlabel', 'rounds', 'hourlyround', 'roundno']
    },
    {
      canonical: 'checkingdate',
      synonyms: ['checkingdate', 'date', 'checkingDate']
    },
    {
      canonical: 'style',
      synonyms: ['style', 'stylename', 'style_name', 'styles', 'stylenames']
    },
    {
      canonical: 'color',
      synonyms: ['color', 'colour', 'colors', 'colours']
    },
    {
      canonical: 'workordernumber',
      synonyms: ['workordernumber', 'workorderno', 'workorderNumber', 'workorderNo', 'wo', 'wonum', 'wonumber']
    },
    {
      canonical: 'unit',
      synonyms: ['unit', 'units']
    },
    {
      canonical: 'line',
      synonyms: ['line', 'lines']
    },
    {
      canonical: 'size',
      synonyms: ['size', 'sizes']
    },
    {
      canonical: 'cupsize',
      synonyms: ['cupsize', 'cup', 'cups']
    },
    {
      canonical: 'images',
      synonyms: ['images', 'image', 'attachedimages', 'attachedimage', 'photos', 'photo', 'evidence', 'complaintimages', 'complaintphotos']
    }
  ];

  const recordKeys = Object.keys(record);
  
  // 1. Exact case-insensitive alphanumeric first
  const exactMatchKey = recordKeys.find(k => k.toLowerCase().replace(/[^a-z0-9]/g, '') === normHeader);
  if (exactMatchKey !== undefined && record[exactMatchKey] !== undefined && record[exactMatchKey] !== null) {
    return record[exactMatchKey];
  }

  // 2. Synonyms groups
  const matchingGroup = groups.find(g => g.synonyms.includes(normHeader) || g.canonical === normHeader);
  if (matchingGroup) {
    for (const syn of matchingGroup.synonyms) {
      const matchKey = recordKeys.find(k => k.toLowerCase().replace(/[^a-z0-9]/g, '') === syn);
      if (matchKey !== undefined && record[matchKey] !== undefined && record[matchKey] !== null && record[matchKey] !== '') {
        return record[matchKey];
      }
    }
  }

  // 3. Fallback
  const val = record[header];
  return val !== undefined ? val : "";
}

function generateUuid() {
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function(c) {
    const r = Math.random() * 16 | 0;
    const v = c === 'x' ? r : (r & 0x3 | 0x8);
    return v.toString(16);
  });
}

export const DEFAULT_SETTINGS = {
  ZONE: [],
  SUPPLIER: [],
  SUPPLIERS: [],
  ITEMS: [],
  COLOR: ['BLACK', 'WHITE', 'NAVY'],
  DEFECTS: ['STAIN', 'HOLE', 'SHADING'],
  WORKERS: ['WORKER 1', 'WORKER 2'],
  MACHINE: ['M001', 'M002'],
  OPERATION: ['OP 1', 'OP 2'],
  SIZE: ['S', 'M', 'L', 'XL'],
  CUPSIZE: ['A', 'B', 'C'],
  UNIT: [],
  LINE: ['LINE 1', 'LINE 2'],
  STYLE_NAME: ['STYLE A', 'STYLE B', 'STYLE C', 'STYLE 1', 'STYLE 2']
};

const OFFLINE_SEED_USERS = [
  { userCode: 'U001', username: 'user1', password: 'pass1', role: 'USER' as const, location: 'UNIT A', zone: 'SYSTEM', restrictions: [], canDownload: true },
  { userCode: 'A001', username: 'admin', password: 'admin123', role: 'ADMIN' as const, location: 'SYSTEM', zone: 'SYSTEM', restrictions: [], canDownload: true },
  { userCode: 'W001', username: 'wo1', password: '123', role: 'WORKORDER' as const, location: 'UNIT A', zone: 'SYSTEM', restrictions: [], canDownload: true }
];

const OFFLINE_SEED_WORKORDERS = [
  { id: '1', workorderNumber: 'WO-2026-001', buyer: 'Blossom Brand', style: 'Polo Shirt', item: 'ITEM 1', color: 'BLACK', orderQty: 1200, unit: 'UNIT 1', line: 'LINE 1', shipDate: '2026-06-15', status: 'CUTTING', timestamp: new Date().toISOString() },
  { id: '2', workorderNumber: 'WO-2026-002', buyer: 'Aura Fashion', style: 'Summer Dress', item: 'ITEM 2', color: 'NAVY', orderQty: 850, unit: 'UNIT 2', line: 'LINE 2', shipDate: '2026-06-20', status: 'INLINE', timestamp: new Date().toISOString() },
  { id: '3', workorderNumber: 'WO-2026-003', buyer: 'Apex Sport', style: 'Running Shorts', item: 'ITEM 1', color: 'WHITE', orderQty: 2000, unit: 'UNIT 1', line: 'LINE 1', shipDate: '2026-06-30', status: 'ENDLINE', timestamp: new Date().toISOString() }
];

const mapDefaultSettingsToRows = () => {
  const categories = ['ZONE', 'SUPPLIER', 'ITEMS', 'COLOR', 'DEFECTS', 'WORKERS', 'MACHINE', 'OPERATION', 'SIZE', 'CUPSIZE', 'UNIT', 'LINE', 'STYLE_NAME'];
  let maxLen = 0;
  categories.forEach(cat => {
    const list = DEFAULT_SETTINGS[cat as keyof typeof DEFAULT_SETTINGS];
    if (list && list.length > maxLen) maxLen = list.length;
  });

  const records: any[] = [];
  for (let i = 0; i < maxLen; i++) {
    const record: any = {};
    categories.forEach(cat => {
      const list = DEFAULT_SETTINGS[cat as keyof typeof DEFAULT_SETTINGS];
      const val = list && list[i];
      record[cat] = val !== undefined && val !== null ? val : "";
    });
    records.push(record);
  }
  return records;
};

export const sheetsService = {
  getSpreadsheetId(): string | null {
    if (localStorage.getItem('BQOS_DEMO_MODE') === 'true') {
      return 'DEMO_SANDBOX_SPREADSHEET_ID';
    }
    return localStorage.getItem('VITE_SPREADSHEET_ID');
  },

  setSpreadsheetId(id: string) {
    if (localStorage.getItem('BQOS_DEMO_MODE') === 'true') {
      return;
    }
    if (id.includes('/d/')) {
      const match = id.match(/\/d\/([a-zA-Z0-9-_]+)/);
      if (match) id = match[1];
    }
    localStorage.setItem('VITE_SPREADSHEET_ID', id.trim());
  },

  // OFFLINE FALLBACK ENGINE
  getOfflineData(sheetName: string): any[] {
    const key = `bqos_local_sheet_${sheetName}`;
    const stored = localStorage.getItem(key);
    if (stored) {
      try {
        return JSON.parse(stored);
      } catch (e) {
        console.warn(`Failed to parse offline data for ${sheetName}`);
      }
    }

    // Seed defaults
    let initial: any[] = [];
    if (sheetName === 'USERS') {
      initial = OFFLINE_SEED_USERS;
    } else if (sheetName === 'ZONE') {
      initial = [];
    } else if (sheetName === 'WORKORDER') {
      initial = OFFLINE_SEED_WORKORDERS;
    } else if (sheetName === 'SETTINGS' || sheetName === 'GLOBAL') {
      initial = mapDefaultSettingsToRows();
    } else if (sheetName === 'CUSTOMER_COMPLAINTS' || sheetName === 'CUSTOMER COMPLAINTS') {
      initial = [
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
          createdBy: "ADITHYA",
          zone: "ALL",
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
          createdBy: "ADITHYA",
          zone: "ALL",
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
      ];
    } else if (sheetName === 'INLINE' || sheetName === 'SEWING_DEFECT') {
      initial = [
        {
          id: "sew-offline-mock-01",
          zone: "KERALA",
          wo: "WO-2026-001",
          workorderNumber: "WO-2026-001",
          checkingDate: "2026-06-17",
          date: "2026-06-17",
          worker: "John Doe",
          machine: "M001",
          round: "9 TO 10",
          roundIndex: 1,
          checkedQty: 50,
          pcsChecked: 50,
          complaintPcs: 0,
          failQty: 0,
          remarks: "Stitches are clean and stable.",
          item: "ITEM 1",
          style: "Polo Shirt",
          color: "BLACK",
          line: "LINE 1",
          unit: "UNIT A",
          inspector: "admin",
          timestamp: "2026-06-17T09:12:00.000Z"
        },
        {
          id: "sew-offline-mock-02",
          zone: "KERALA",
          wo: "WO-2026-001",
          workorderNumber: "WO-2026-001",
          checkingDate: "2026-06-17",
          date: "2026-06-17",
          worker: "John Doe",
          machine: "M001",
          round: "10 TO 11",
          roundIndex: 2,
          checkedQty: 48,
          pcsChecked: 48,
          complaintPcs: 1,
          failQty: 1,
          remarks: "1 puckering issue corrected on collar attachment.",
          item: "ITEM 1",
          style: "Polo Shirt",
          color: "BLACK",
          line: "LINE 1",
          unit: "UNIT A",
          inspector: "admin",
          timestamp: "2026-06-17T10:15:00.000Z"
        },
        {
          id: "sew-offline-mock-03",
          zone: "KERALA",
          wo: "WO-2026-001",
          workorderNumber: "WO-2026-001",
          checkingDate: "2026-06-17",
          date: "2026-06-17",
          worker: "John Doe",
          machine: "M001",
          round: "11 TO 12",
          roundIndex: 3,
          checkedQty: 52,
          pcsChecked: 52,
          complaintPcs: 0,
          failQty: 0,
          remarks: "Running steady, excellent tension.",
          item: "ITEM 1",
          style: "Polo Shirt",
          color: "BLACK",
          line: "LINE 1",
          unit: "UNIT A",
          inspector: "admin",
          timestamp: "2026-06-17T11:20:00.000Z"
        },
        {
          id: "sew-offline-mock-04",
          zone: "KERALA",
          wo: "WO-2026-001",
          workorderNumber: "WO-2026-001",
          checkingDate: "2026-06-17",
          date: "2026-06-17",
          worker: "John Doe",
          machine: "M001",
          round: "12 TO 1.30",
          roundIndex: 4,
          checkedQty: 50,
          pcsChecked: 50,
          complaintPcs: 0,
          failQty: 0,
          remarks: "Operations clean.",
          item: "ITEM 1",
          style: "Polo Shirt",
          color: "BLACK",
          line: "LINE 1",
          unit: "UNIT A",
          inspector: "admin",
          timestamp: "2026-06-17T12:30:00.000Z"
        },
        {
          id: "sew-offline-mock-05",
          zone: "KERALA",
          wo: "WO-2026-001",
          workorderNumber: "WO-2026-001",
          checkingDate: "2026-06-17",
          date: "2026-06-17",
          worker: "John Doe",
          machine: "M001",
          round: "1.30 TO 2.30",
          roundIndex: 5,
          checkedQty: 49,
          pcsChecked: 49,
          complaintPcs: 1,
          failQty: 1,
          remarks: "1 needle skipped stitch, needle replaced.",
          item: "ITEM 1",
          style: "Polo Shirt",
          color: "BLACK",
          line: "LINE 1",
          unit: "UNIT A",
          inspector: "admin",
          timestamp: "2026-06-17T14:12:00.000Z"
        },
        {
          id: "sew-offline-mock-06",
          zone: "KERALA",
          wo: "WO-2026-001",
          workorderNumber: "WO-2026-001",
          checkingDate: "2026-06-17",
          date: "2026-06-17",
          worker: "John Doe",
          machine: "M001",
          round: "2.30 TO 3.30",
          roundIndex: 6,
          checkedQty: 51,
          pcsChecked: 51,
          complaintPcs: 0,
          failQty: 0,
          remarks: "No issues observed.",
          item: "ITEM 1",
          style: "Polo Shirt",
          color: "BLACK",
          line: "LINE 1",
          unit: "UNIT A",
          inspector: "admin",
          timestamp: "2026-06-17T15:10:00.000Z"
        },
        {
          id: "sew-offline-mock-07",
          zone: "KERALA",
          wo: "WO-2026-001",
          workorderNumber: "WO-2026-001",
          checkingDate: "2026-06-17",
          date: "2026-06-17",
          worker: "John Doe",
          machine: "M001",
          round: "3.30 TO 4.30",
          roundIndex: 7,
          checkedQty: 48,
          pcsChecked: 48,
          complaintPcs: 0,
          failQty: 0,
          remarks: "Consistent stitch spacing.",
          item: "ITEM 1",
          style: "Polo Shirt",
          color: "BLACK",
          line: "LINE 1",
          unit: "UNIT A",
          inspector: "admin",
          timestamp: "2026-06-17T16:15:00.000Z"
        },
        {
          id: "sew-offline-mock-08",
          zone: "KERALA",
          wo: "WO-2026-001",
          workorderNumber: "WO-2026-001",
          checkingDate: "2026-06-17",
          date: "2026-06-17",
          worker: "John Doe",
          machine: "M001",
          round: "4.30 TO 5.30",
          roundIndex: 8,
          checkedQty: 50,
          pcsChecked: 50,
          complaintPcs: 0,
          failQty: 0,
          remarks: "Finished daily rounds.",
          item: "ITEM 1",
          style: "Polo Shirt",
          color: "BLACK",
          line: "LINE 1",
          unit: "UNIT A",
          inspector: "admin",
          timestamp: "2026-06-17T17:15:00.000Z"
        }
      ];
    }
    localStorage.setItem(key, JSON.stringify(initial));
    return initial;
  },

  saveOfflineData(sheetName: string, record: any) {
    const key = `bqos_local_sheet_${sheetName}`;
    const current = this.getOfflineData(sheetName);
    const existingIdx = current.findIndex(item => String(item.id || item.workorderNumber || item.userCode) === String(record.id || record.workorderNumber || record.userCode));
    if (existingIdx !== -1) {
      current[existingIdx] = { ...current[existingIdx], ...record };
    } else {
      current.unshift(record);
    }
    localStorage.setItem(key, JSON.stringify(current));
  },

  saveOfflineBulk(sheetName: string, records: any[]) {
    const key = `bqos_local_sheet_${sheetName}`;
    const current = this.getOfflineData(sheetName);
    records.forEach(r => {
      if (!r.id && !r.workorderNumber) {
        r.id = generateUuid();
      }
      current.push(r);
    });
    localStorage.setItem(key, JSON.stringify(current));
  },

  updateOfflineData(sheetName: string, record: any) {
    const key = `bqos_local_sheet_${sheetName}`;
    const current = this.getOfflineData(sheetName);
    
    const recId = String(record.id || '').trim().toLowerCase();
    const recWo = String(record.workorderNumber || record.wo || '').trim().toUpperCase();
    const recUserCode = String(record.userCode || '').trim().toLowerCase();
    const recOldUserCode = String(record.oldUserCode || '').trim().toLowerCase();
    const recUsername = String(record.username || '').trim().toLowerCase();
    const recOldUsername = String(record.oldUsername || '').trim().toLowerCase();

    const isUserSheet = sheetName === 'USERS' || sheetName.toUpperCase().includes('USER');

    const idx = current.findIndex(item => {
      if (isUserSheet) {
        const itemCode = String(item.userCode || '').trim().toLowerCase();
        const itemName = String(item.username || '').trim().toLowerCase();
        const itemId = String(item.id || '').trim().toLowerCase();

        if (recId && itemId && itemId === recId) return true;
        if (recOldUserCode && itemCode && itemCode === recOldUserCode) return true;
        if (recUserCode && itemCode && itemCode === recUserCode) return true;
        if (recOldUsername && itemName && itemName === recOldUsername) return true;
        if (recUsername && itemName && itemName === recUsername) return true;
        return false;
      }
      if (recId && item.id) {
        return String(item.id).trim().toLowerCase() === recId;
      }
      if (recWo && (item.workorderNumber || item.wo)) {
        const itemWo = String(item.workorderNumber || item.wo).trim().toUpperCase();
        if (record.style || item.style) {
          return itemWo === recWo && String(item.style || '').trim().toUpperCase() === String(record.style || '').trim().toUpperCase();
        }
        return itemWo === recWo;
      }
      return false;
    });

    if (idx !== -1) {
      current[idx] = { ...current[idx], ...record };
    } else {
      current.push(record);
    }
    localStorage.setItem(key, JSON.stringify(current));

    if (isUserSheet) {
      try {
        localStorage.setItem('bqos_cache_users', JSON.stringify(current));
        const sessionRaw = localStorage.getItem('bqos_session');
        if (sessionRaw) {
          const session = JSON.parse(sessionRaw);
          const sCode = String(session.userCode || '').trim().toLowerCase();
          const sName = String(session.username || '').trim().toLowerCase();
          if ((recOldUserCode && sCode === recOldUserCode) || (recUserCode && sCode === recUserCode) || (recOldUsername && sName === recOldUsername) || (recUsername && sName === recUsername)) {
            const updatedSession = { ...session, ...record };
            localStorage.setItem('bqos_session', JSON.stringify(updatedSession));
          }
        }
      } catch (e) {}
    }
  },

  deleteOfflineData(sheetName: string, id: any) {
    const key = `bqos_local_sheet_${sheetName}`;
    const current = this.getOfflineData(sheetName);
    const filtered = current.filter(item => 
      String(item.id || item.workorderNumber || item.userCode) !== String(id)
    );
    localStorage.setItem(key, JSON.stringify(filtered));
  },

  clearSheetCache(sheetName?: string) {
    if (sheetName) {
      const canonical = this.getCanonicalBase(sheetName);
      for (const key of sheetDataCache.keys()) {
        if (key === canonical || key.startsWith(canonical + '::') || key.includes(canonical)) {
          sheetDataCache.delete(key);
        }
      }
      for (const key of sheetHeadersCache.keys()) {
        if (key === canonical || key.includes(canonical)) {
          sheetHeadersCache.delete(key);
        }
      }
    } else {
      sheetDataCache.clear();
      sheetHeadersCache.clear();
    }
  },

  getCachedData(sheetName: string): any[] | null {
    const canonical = this.getCanonicalBase(sheetName);
    const cached = sheetDataCache.get(canonical);
    if (cached && Array.isArray(cached.data) && cached.data.length > 0 && (Date.now() - cached.timestamp < SHEET_CACHE_TTL)) {
      return cached.data;
    }
    return null;
  },

  async getSpreadsheetMetadata(spreadsheetId: string, forceFresh = false): Promise<any> {
    if (!forceFresh && cachedSpreadsheetMetadata && cachedSpreadsheetMetadata.id === spreadsheetId && (Date.now() - cachedSpreadsheetMetadata.timestamp < 180000)) {
      return cachedSpreadsheetMetadata.data;
    }
    const data = await this.request(spreadsheetId);
    cachedSpreadsheetMetadata = { id: spreadsheetId, timestamp: Date.now(), data };
    return data;
  },

  async request(path: string, options: RequestInit = {}) {
    const accessToken = getAccessToken();
    if (!accessToken) {
      throw new Error('AUTH_REQUIRED');
    }

    const headers = new Headers(options.headers || {});
    headers.set('Authorization', `Bearer ${accessToken}`);
    headers.set('Content-Type', 'application/json');

    const res = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${path}`, {
      ...options,
      headers
    });

    if (res.status === 401) {
      localStorage.removeItem('GOOGLE_ACCESS_TOKEN');
      throw new Error('AUTH_REQUIRED');
    }

    if (!res.ok) {
      const text = await res.text();
      let err;
      try {
        err = JSON.parse(text);
      } catch (e) {
        err = { error: { message: text } };
      }
      throw new Error(err?.error?.message || `Google API error: ${res.status}`);
    }

    return await res.json();
  },

  async checkSpreadsheetValid(id: string): Promise<boolean> {
    if (localStorage.getItem('BQOS_DEMO_MODE') === 'true') {
      return true;
    }
    try {
      const accessToken = getAccessToken();
      if (!accessToken) return false;
      const res = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${id}`, {
        headers: { 'Authorization': `Bearer ${accessToken}` }
      });
      return res.ok;
    } catch (e) {
      return false;
    }
  },

  async createNewSpreadsheet(): Promise<string> {
    if (localStorage.getItem('BQOS_DEMO_MODE') === 'true') {
      return 'DEMO_SANDBOX_SPREADSHEET_ID';
    }

    const defaultSheets = [
      'USERS', 
      'MATERIAL REPORT',
      'WORKORDER', 'SETTINGS', 'ADMIN', 
      'CUTTING QUALITY', 'INLINE', 
      'ENDLINE QUALITY', 'AQL REPORT', 'FINAL AUDIT'
    ];

    const body = {
      properties: {
        title: "BQOS - Blossom Quality Operation System"
      },
      sheets: defaultSheets.map(title => ({
        properties: { title }
      }))
    };

    const data = await this.request('', {
      method: 'POST',
      body: JSON.stringify(body)
    });

    const id = data.spreadsheetId;
    this.setSpreadsheetId(id);

    // Seed default USERS and SETTINGS
    try {
      const defaultUser = {
        userCode: 'A001',
        username: 'admin',
        password: 'admin123',
        role: 'ADMIN',
        location: 'KERALA',
        restrictions: [],
        canDownload: true
      };
      
      await this.saveData('USERS', defaultUser);

      await this.saveSettings('SETTINGS', DEFAULT_SETTINGS);
    } catch (seedError) {
      console.warn('Seeding spreadsheet database failed, will lazy seed rows:', seedError);
    }

    return id;
  },

  async ensureSheetExists(sheetName: string) {
    if (localStorage.getItem('BQOS_DEMO_MODE') === 'true') return;
    const spreadsheetId = this.getSpreadsheetId();
    if (!spreadsheetId) throw new Error('SPREADSHEET_NOT_FOUND');

    const metadata = await this.getSpreadsheetMetadata(spreadsheetId);
    const existing = metadata.sheets?.some((s: any) => String(s.properties?.title || '').toUpperCase().trim() === String(sheetName).toUpperCase().trim());

    if (!existing) {
      cachedSpreadsheetMetadata = null;
      await this.request(`${spreadsheetId}:batchUpdate`, {
        method: 'POST',
        body: JSON.stringify({
          requests: [{
            addSheet: {
              properties: { title: sheetName }
            }
          }]
        })
      });
    }
  },

  getCanonicalBase(baseName: string): string {
    if (!baseName) return '';
    const norm = baseName.toUpperCase().trim();
    
    let cleanBase = norm;
    const hyphenIdx = norm.indexOf(' - ');
    if (hyphenIdx !== -1) {
      cleanBase = norm.slice(0, hyphenIdx).trim();
    }
    
    const mapping: { [key: string]: string } = {
      'USERS': 'USERS', 'USER': 'USERS', 'SERVER USERS': 'USERS', 'USERLOGIN DETAILS': 'USERS', 'USERLOGIN': 'USERS', 'USER LOGIN': 'USERS', 'USER_LOGIN': 'USERS', 'USER_LOGIN_DETAILS': 'USERS', 'USERLOGIN_DETAILS': 'USERS', 'SERVER_USERS': 'USERS',
      'MATERIAL': 'MATERIAL', 'MATERIAL REPORT': 'MATERIAL', 'MATERIAL QUALITY': 'MATERIAL', 'MATERIAL INSPECTION': 'MATERIAL', 'STORE MATERIAL INSPECTION DATA': 'MATERIAL',
      'CUTTING': 'CUTTING', 'CUTTING QUALITY': 'CUTTING', 'CUTTING REPORT': 'CUTTING',
      'INLINE': 'INLINE', 'INLINE REPORT': 'INLINE', 'INLINE QUALITY': 'INLINE', 'SEWING DEFECT': 'INLINE', 'SEWING DEFECTS': 'INLINE', '8ROUND SYSTEM': 'INLINE', '8ROUND': 'INLINE', '8 ROUND SYSTEM': 'INLINE', '8ROUND_SYSTEM': 'INLINE', '8 ROUNDS': 'INLINE',
      'ENDLINE': 'ENDLINE', 'ENDLINE QUALITY': 'ENDLINE', 'ENDLINE REPORT': 'ENDLINE',
      'AQL': 'AQL', 'AQL REPORT': 'AQL', 'AQL INSPECTION': 'AQL',
      'WORKORDER': 'WORKORDER', 'WORKORDERS': 'WORKORDER', 'WORK ORDER': 'WORKORDER',
      'FINAL AUDIT': 'FINAL AUDIT', 'FINAL AUDIT REPORT': 'FINAL AUDIT', 'FINAL REPORT': 'FINAL AUDIT', 'FINAL': 'FINAL AUDIT',
      'REWORK': 'REWORK', 'REWORK REPORT': 'REWORK', 'REWORK QUALITY': 'REWORK',
      'REPORTS_SOP': 'REPORTS_SOP', 'REPORTS_SOPDATA': 'REPORTS_SOP', 'SOP': 'REPORTS_SOP', 'REPORTS - SOP': 'REPORTS_SOP', 'SOP REPORTS': 'REPORTS_SOP', 'SOP_REPORTS': 'REPORTS_SOP', 'REPORTS & SOPS': 'REPORTS_SOP', 'REPORTS': 'REPORTS_SOP', 'SOPS': 'REPORTS_SOP',
      'CUSTOMER_COMPLAINTS': 'CUSTOMER_COMPLAINTS', 'CUSTOMER COMPLAINTS': 'CUSTOMER_COMPLAINTS', 'CUSTOMER COMPLAINT': 'CUSTOMER_COMPLAINTS', 'CUSTOMER_COMPLAINT': 'CUSTOMER_COMPLAINTS',
      'ZONE': 'ZONE', 'ZONES': 'ZONE', 'ZONE_MAPPINGS': 'ZONE',
      'UNIT': 'UNIT', 'UNITS': 'UNIT',
      'SETTINGS': 'SETTINGS', 'GLOBAL': 'SETTINGS',
      'ADMIN': 'ADMIN'
    };
    
    return mapping[cleanBase] || cleanBase;
  },

  resolveSynonymSheetNameClient(sheetName: string, sheets: any[], record?: any): string {
    const canonical = this.getCanonicalBase(sheetName);
    const systemSheets = ['USERS', 'ZONE', 'UNIT', 'SETTINGS', 'ADMIN', 'REPORTS_SOP', 'CUSTOMER_COMPLAINTS', 'CUSTOMER COMPLAINTS'];
    if (systemSheets.includes(canonical)) {
      return canonical;
    }

    const rawZone = record?.zone || record?.location;
    const zone = String(rawZone || '').trim().toUpperCase();
    if (zone && zone !== 'ALL' && zone !== 'SYSTEM' && zone !== 'WORKORDER' && zone !== 'COMMON') {
      return canonical + " - " + zone;
    }

    // Dynamic resolution alignment to match the pre-existing unzoned sheets in the spreadsheet
    const sheetTitles = (sheets || []).map(s => String(s?.properties?.title || s?.name || s || '').toUpperCase().trim());
    if (canonical === 'CUTTING' && sheetTitles.includes('CUTTING QUALITY')) {
      return 'CUTTING QUALITY';
    }
    if (canonical === 'MATERIAL' && sheetTitles.includes('MATERIAL REPORT')) {
      return 'MATERIAL REPORT';
    }
    if (canonical === 'ENDLINE' && sheetTitles.includes('ENDLINE QUALITY')) {
      return 'ENDLINE QUALITY';
    }
    if (canonical === 'AQL' && sheetTitles.includes('AQL REPORT')) {
      return 'AQL REPORT';
    }

    return canonical;
  },

  async getData(sheetName: string): Promise<any[]> {
    if (localStorage.getItem('BQOS_DEMO_MODE') === 'true') {
      return this.getOfflineData(sheetName);
    }

    const spreadsheetId = this.getSpreadsheetId();
    if (!spreadsheetId) throw new Error('SPREADSHEET_NOT_FOUND');

    const canonicalKeys: { [key: string]: string } = {
      'MATERIAL': 'MATERIAL',
      'MATERIAL REPORT': 'MATERIAL',
      'MATERIAL QUALITY': 'MATERIAL',
      'CUTTING': 'CUTTING',
      'CUTTING QUALITY': 'CUTTING',
      'CUTTING REPORT': 'CUTTING',
      'INLINE': 'INLINE',
      'INLINE REPORT': 'INLINE',
      'INLINE QUALITY': 'INLINE',
      'ENDLINE': 'ENDLINE',
      'ENDLINE QUALITY': 'ENDLINE',
      'ENDLINE REPORT': 'ENDLINE',
      'AQL': 'AQL',
      'AQL REPORT': 'AQL',
      'AQL INSPECTION': 'AQL',
      'FINAL': 'FINAL AUDIT',
      'FINAL AUDIT': 'FINAL AUDIT',
      'FINAL AUDIT REPORT': 'FINAL AUDIT',
      'FINAL REPORT': 'FINAL AUDIT',
      'WORKORDER': 'WORKORDER',
      'WORKORDERS': 'WORKORDER',
      'WORK ORDER': 'WORKORDER',
      'REPORTS_SOP': 'REPORTS_SOP',
      'CUSTOMER_COMPLAINTS': 'CUSTOMER_COMPLAINTS',
      'CUSTOMER COMPLAINTS': 'CUSTOMER_COMPLAINTS',
      'CUSTOMER COMPLAINT': 'CUSTOMER_COMPLAINTS',
      'CUSTOMER_COMPLAINT': 'CUSTOMER_COMPLAINTS',
      'ZONE': 'ZONE',
      'REWORK': 'REWORK',
      'REWORK REPORT': 'REWORK',
      'REWORK QUALITY': 'REWORK'
    };

    const normBase = sheetName.toUpperCase().trim();
    const canonicalName = canonicalKeys[normBase] || sheetName;

    // 1. Fast cache check (instant response for all devices)
    const cached = sheetDataCache.get(canonicalName);
    if (cached && (Date.now() - cached.timestamp < SHEET_CACHE_TTL) && Array.isArray(cached.data) && cached.data.length > 0) {
      return cached.data;
    }

    try {
      const metadata = await this.getSpreadsheetMetadata(spreadsheetId);
      const sheetTitles = (metadata.sheets || []).map((s: any) => s.properties?.title || "");

      const synonymsMap: { [key: string]: string[] } = {
        'USERS': ['USERS'],
        'CUSTOMER_COMPLAINTS': [
          'CUSTOMER_COMPLAINTS', 'CUSTOMER COMPLAINTS', 'CUSTOMER COMPLAINT', 'CUSTOMER_COMPLAINT', 'CUSTOMER COMPLAINT REGISTER',
          'CUSTOMER_COMPLAINTS - KERALA', 'CUSTOMER COMPLAINTS - KERALA',
          'CUSTOMER_COMPLAINTS - TIRUPUR', 'CUSTOMER COMPLAINTS - TIRUPUR',
          'CUSTOMER_COMPLAINTS - BANGLORE', 'CUSTOMER COMPLAINTS - BANGLORE'
        ],
        'MATERIAL': [
          'MATERIAL', 'MATERIAL - KERALA', 'MATERIAL - TIRUPUR', 'MATERIAL - BANGLORE',
          'MATERIAL REPORT', 'MATERIAL QUALITY', 'MATERIAL INSPECTION', 'STORE MATERIAL INSPECTION DATA',
          'MATERIAL REPORT - KERALA', 'MATERIAL REPORT - TIRUPUR', 'MATERIAL REPORT - BANGLORE',
          'MATERIAL QUALITY - KERALA', 'MATERIAL QUALITY - TIRUPUR', 'MATERIAL QUALITY - BANGLORE',
          'MATERIAL REPORT KERALA', 'MATERIAL REPORT TIRUPUR', 'MATERIAL REPORT BANGLORE'
        ],
        'CUTTING': ['CUTTING', 'CUTTING QUALITY', 'CUTTING REPORT', 'CUTTING - KERALA', 'CUTTING - TIRUPUR', 'CUTTING - BANGLORE'],
        'INLINE': ['INLINE', 'INLINE REPORT', 'INLINE QUALITY', 'SEWING DEFECT', 'SEWING DEFECTS', 'INLINE - KERALA', 'INLINE - TIRUPUR', 'INLINE - BANGLORE', '8ROUND SYSTEM', '8ROUND SYSTEM - KERALA', '8ROUND SYSTEM - TIRUPUR', '8ROUND SYSTEM - BANGLORE', '8ROUND_SYSTEM', '8 ROUND SYSTEM', '8ROUND', '8 ROUNDS'],
        'ENDLINE': ['ENDLINE', 'ENDLINE QUALITY', 'ENDLINE REPORT', 'ENDLINE - KERALA', 'ENDLINE - TIRUPUR', 'ENDLINE - BANGLORE'],
        'AQL': ['AQL', 'AQL REPORT', 'AQL INSPECTION', 'AQL - KERALA', 'AQL - TIRUPUR', 'AQL - BANGLORE'],
        'FINAL AUDIT': ['FINAL AUDIT', 'FINAL AUDIT REPORT', 'FINAL REPORT', 'FINAL', 'FINAL - KERALA', 'FINAL - TIRUPUR', 'FINAL - BANGLORE'],
        'WORKORDER': ['WORKORDER', 'WORKORDERS', 'WORK ORDER', 'WORKORDER - KERALA', 'WORKORDER - TIRUPUR', 'WORKORDER - BANGLORE'],
        'REPORTS_SOP': ['REPORTS_SOP', 'REPORTS - SOP', 'SOP REPORTS', 'SOP_REPORTS', 'REPORTS & SOPS', 'REPORTS', 'SOPS'],
        'ZONE': ['ZONE', 'ZONES'],
        'REWORK': ['REWORK', 'REWORK REPORT', 'REWORK QUALITY', 'REWORK - KERALA', 'REWORK - TIRUPUR', 'REWORK - BANGLORE']
      };

      const possibleNames = synonymsMap[canonicalName] || [sheetName];
      let allValues: any[] = [];
      const seenIds = new Set();

      // Find all matching sheets inside the spreadsheet for aggregation
      let matchingTitles = sheetTitles.filter((title: string) => {
        const uTitle = title.toUpperCase().trim();
        if (canonicalName === 'USERS' || canonicalName === 'SETTINGS' || canonicalName === 'ADMIN') {
          return uTitle === canonicalName;
        }
        const uPossibleNames = possibleNames.map(pn => pn.toUpperCase().trim());
        if (uPossibleNames.includes(uTitle)) return true;
        return uPossibleNames.some(pn => uTitle.startsWith(pn + " - ") || uTitle.startsWith(pn + " ") || uTitle === pn);
      });

      if (matchingTitles.length === 0) {
        const resolvedName = this.resolveSynonymSheetNameClient(sheetName, metadata.sheets || []);
        matchingTitles.push(resolvedName);
      }

      const isSop = canonicalName === 'REPORTS_SOP';

      // 2. Fetch all matching sub-sheets concurrently in parallel for ultra-high speed
      const titleResults = await Promise.allSettled(
        matchingTitles.map(async (title) => {
          let headers: string[] = [];
          let rowValues: any[][] = [];

          if (isSop) {
            // SOP sheets need rich hyperlink formatting
            try {
              const gridData = await this.request(`${spreadsheetId}?ranges=${encodeURIComponent(title)}!A1:Z5000&fields=sheets(data(rowData(values(formattedValue,hyperlink,userEnteredValue,textFormatRuns))))`);
              const rowData = gridData?.sheets?.[0]?.data?.[0]?.rowData;
              if (Array.isArray(rowData) && rowData.length >= 2) {
                const headerCells = rowData[0].values || [];
                headers = headerCells.map((c: any) => String(c?.formattedValue || c?.userEnteredValue?.stringValue || '').trim()).filter(Boolean);
                
                if (headers.length > 0) {
                  for (let i = 1; i < rowData.length; i++) {
                    const cells = rowData[i].values || [];
                    const rowArr: any[] = [];
                    let hasAnyVal = false;
                    for (let j = 0; j < headers.length; j++) {
                      const cell = cells[j];
                      if (!cell) {
                        rowArr.push('');
                        continue;
                      }
                      const linkUri = cell.hyperlink || cell.textFormatRuns?.find((r: any) => r?.format?.link?.uri)?.format?.link?.uri;
                      let cellVal: any = '';
                      if (cell.userEnteredValue?.formulaValue) {
                        cellVal = cell.userEnteredValue.formulaValue;
                      } else if (linkUri) {
                        cellVal = `=HYPERLINK("${linkUri}", "${cell.formattedValue || cell.userEnteredValue?.stringValue || 'Image'}")`;
                      } else if (cell.userEnteredValue?.stringValue !== undefined) {
                        cellVal = cell.userEnteredValue.stringValue;
                      } else if (cell.formattedValue !== undefined) {
                        cellVal = cell.formattedValue;
                      } else if (cell.userEnteredValue?.numberValue !== undefined) {
                        cellVal = cell.userEnteredValue.numberValue;
                      } else if (cell.userEnteredValue?.boolValue !== undefined) {
                        cellVal = cell.userEnteredValue.boolValue;
                      }
                      if (cellVal !== '' && cellVal !== null && cellVal !== undefined) {
                        hasAnyVal = true;
                      }
                      rowArr.push(cellVal);
                    }
                    if (hasAnyVal) {
                      rowValues.push(rowArr);
                    }
                  }
                }
              }
            } catch (sopErr) {
              // Fallback to standard values
            }
          }

          // Ultra-fast values endpoint for all standard sheets or fallback (up to 30,000 rows for large item catalogs)
          if (headers.length === 0 || rowValues.length === 0) {
            const data = await this.request(`${spreadsheetId}/values/${encodeURIComponent(title)}!A1:Z30000?valueRenderOption=FORMULA`);
            if (data.values && data.values.length >= 2) {
              headers = data.values[0];
              rowValues = data.values.slice(1);
            }
          }

          if (headers.length === 0 || rowValues.length === 0) return [];

          const records: any[] = [];
          for (let i = 0; i < rowValues.length; i++) {
            const row = rowValues[i];
            const record: any = {};
            for (let j = 0; j < headers.length; j++) {
              const header = headers[j];
              let val = row[j] !== undefined ? row[j] : '';
              
              if (typeof val === 'string' && (val.startsWith('{') || val.startsWith('['))) {
                try {
                  val = JSON.parse(val);
                } catch (e) {}
              }
              record[header] = val;
              
              // Map to canonical keys for safe usage across the application
              const normKey = String(header || '').trim().toLowerCase().replace(/[^a-z0-9]/g, '');
              const hasLocationCol = headers.some((h: string) => String(h || '').trim().toLowerCase().replace(/[^a-z0-9]/g, '') === 'location');
              const hasZoneCol = headers.some((h: string) => String(h || '').trim().toLowerCase().replace(/[^a-z0-9]/g, '') === 'zone');

              if (normKey === 'usercode') record['userCode'] = val;
              if (normKey === 'username' || normKey === 'name') record['username'] = val;
              if (normKey === 'password') record['password'] = val;
              if (normKey === 'role') record['role'] = val;
              if (normKey === 'location') {
                record['location'] = val;
                if (!hasZoneCol && record['zone'] === undefined) {
                  record['zone'] = val;
                }
              }
              if (normKey === 'zone' || normKey === 'zones' || normKey === 'zonename' || normKey === 'zonenames') {
                record['zone'] = val;
                if (!hasLocationCol && record['location'] === undefined) {
                  record['location'] = val;
                }
              }
              if (normKey === 'restrictions') record['restrictions'] = val;
              if (normKey === 'candownload') record['canDownload'] = val;

              if (normKey === 'workordernumber' || normKey === 'workorderno' || normKey === 'wo' || normKey === 'wonum' || normKey === 'wonumber' || normKey === 'workorder') record['workorderNumber'] = val;
              if (normKey === 'orderqty' || normKey === 'qty' || normKey === 'quantity') {
                record['orderQty'] = val;
                record['quantity'] = val;
              }
              if (normKey === 'style' || normKey === 'stylename') {
                record['style'] = val;
                record['styleName'] = val;
              }
              if (normKey === 'size' || normKey === 'sizes') {
                record['size'] = val;
              }
              if (normKey === 'cup' || normKey === 'cupsize' || normKey === 'cups') {
                record['cup'] = val;
              }
              if (normKey === 'item') record['item'] = val;
              if (normKey === 'color' || normKey === 'colour') {
                record['color'] = val;
                record['colour'] = val;
              }
              if (normKey === 'unit') record['unit'] = val;
              if (normKey === 'line') record['line'] = val;
              if (normKey === 'shipdate') record['shipDate'] = val;
              if (normKey === 'status') record['status'] = val;

              if (normKey === 'worker' || normKey === 'workername' || normKey === 'operator' || normKey === 'operatorname') {
                record['worker'] = val;
              }
              if (normKey === 'machine' || normKey === 'machineno' || normKey === 'machinenumber') {
                record['machine'] = val;
              }
              if (normKey === 'round' || normKey === 'roundlabel' || normKey === 'rounds' || normKey === 'hourlyround') {
                record['round'] = val;
              }
              if (normKey === 'roundindex' || normKey === 'roundidx') {
                record['roundIndex'] = parseInt(val, 10) || 0;
              }
              if (normKey === 'checkingdate' || normKey === 'checkingDate' || normKey === 'date' || normKey === 'checkingdatetime') {
                record['checkingDate'] = val;
                record['date'] = val;
              }
              if (normKey === 'checkedqty' || normKey === 'pcschecked' || normKey === 'pieceschecked') {
                record['checkedQty'] = parseInt(val, 10) || 0;
                record['pcsChecked'] = parseInt(val, 10) || 0;
              }
              if (normKey === 'complaintpcs' || normKey === 'failqty' || normKey === 'failedpieces') {
                record['complaintPcs'] = parseInt(val, 10) || 0;
                record['failQty'] = parseInt(val, 10) || 0;
              }
              if (
                normKey === 'images' ||
                normKey === 'image' ||
                normKey === 'attachedimages' ||
                normKey === 'attachedimage' ||
                normKey === 'photos' ||
                normKey === 'photo' ||
                normKey === 'evidence' ||
                normKey === 'attachments' ||
                normKey === 'attachment' ||
                normKey === 'complaintimages' ||
                normKey === 'complaintphotos' ||
                normKey.includes('image') ||
                normKey.includes('photo') ||
                normKey.includes('attach') ||
                normKey.includes('evidence')
              ) {
                record['images'] = val;
                record['ATTACHED IMAGES'] = val;
              }
            }

            records.push(record);
          }
          return records;
        })
      );

      for (const res of titleResults) {
        if (res.status === 'fulfilled' && Array.isArray(res.value)) {
          for (const record of res.value) {
            let uniqueId = undefined;
            let shouldDeduplicate = false;

            if (sheetName === 'USERS') {
              uniqueId = record.id || record.userCode;
              shouldDeduplicate = true;
            } else if (sheetName === 'WORKORDER') {
              uniqueId = record.id || `${record.workorderNumber || ''}_${record.style || record.styleName || ''}_${record.colour || record.color || ''}`;
              shouldDeduplicate = true;
            } else {
              uniqueId = record.id || `${record.workorderNumber || record.wo || ''}_${record.checkingDate || record.timestamp || ''}_${record.submodule || ''}_${record.bundleNo || ''}_${record.reworkQty || ''}_${record.checkedQty || ''}`;
              shouldDeduplicate = true;
            }

            if (shouldDeduplicate && uniqueId && uniqueId !== '_____') {
              if (seenIds.has(uniqueId)) continue;
              seenIds.add(uniqueId);
            }
            allValues.push(record);
          }
        }
      }

      // Sort consolidated values on date basis (newest first)
      allValues.sort((a, b) => {
        const dateA = a.timestamp || a.checkingDate || a.receivedDate || a.date || a.createdAt;
        const dateB = b.timestamp || b.checkingDate || b.receivedDate || b.date || b.createdAt;
        if (!dateA && !dateB) return 0;
        if (!dateA) return 1;
        if (!dateB) return -1;
        
        const timeA = new Date(dateA).getTime();
        const timeB = new Date(dateB).getTime();
        if (isNaN(timeA) && isNaN(timeB)) return 0;
        if (isNaN(timeA)) return 1;
        if (isNaN(timeB)) return -1;
        return timeB - timeA;
      });

      // Save in sheetDataCache
      sheetDataCache.set(canonicalName, { timestamp: Date.now(), data: allValues });
      if (canonicalName === 'USERS' && allValues.length > 0) {
        try { localStorage.setItem('bqos_cache_users', JSON.stringify(allValues)); } catch(e){}
      }

      return allValues;
    } catch (error: any) {
      console.warn(`[SHEETS SERVICE] Error reading from Google Sheets (${sheetName}):`, error.message);
      return this.getOfflineData(sheetName);
    }
  },

  async saveData(sheetName: string, record: any): Promise<{ success: boolean }> {
    const isRegistry = ['USERS', 'WORKORDER', 'SETTINGS', 'ZONE', 'UNIT', 'ADMIN'].includes(sheetName.toUpperCase().trim());
    if (!record.id && !isRegistry) {
      record.id = generateUuid();
    }

    if (localStorage.getItem('BQOS_DEMO_MODE') === 'true') {
      this.saveOfflineData(sheetName, record);
      return { success: true };
    }

    const spreadsheetId = this.getSpreadsheetId();
    if (!spreadsheetId) throw new Error('SPREADSHEET_NOT_FOUND');

    const metadata = await this.getSpreadsheetMetadata(spreadsheetId);
    const resolvedName = this.resolveSynonymSheetNameClient(sheetName, metadata.sheets || [], record);

    await this.ensureSheetExists(resolvedName);

    let headers: string[] = [];
    const cachedHeaders = sheetHeadersCache.get(resolvedName);
    if (cachedHeaders && (Date.now() - cachedHeaders.timestamp < HEADERS_CACHE_TTL) && cachedHeaders.headers.length > 0) {
      headers = [...cachedHeaders.headers];
    } else {
      const existingRows = await this.request(`${spreadsheetId}/values/${encodeURIComponent(resolvedName)}!A1:Z1`).catch(() => ({ values: [] }));
      headers = (existingRows.values && existingRows.values[0]) || [];
      if (headers.length > 0) {
        sheetHeadersCache.set(resolvedName, { headers: [...headers], timestamp: Date.now() });
      }
    }

    const normSheet = sheetName.toUpperCase().replace(/[^A-Z0-9]/g, '');
    const normResolved = resolvedName.toUpperCase().replace(/[^A-Z0-9]/g, '');
    const userSynonyms = ['USERS', 'USER', 'SERVER USERS', 'USERLOGIN DETAILS', 'USERLOGIN', 'USER LOGIN', 'USER_LOGIN', 'USER_LOGIN_DETAILS', 'USERLOGIN_DETAILS', 'SERVER_USERS'];
    const isUserSheet = userSynonyms.includes(normSheet) || userSynonyms.includes(normResolved);

    if (headers.length === 0) {
      if (normSheet.indexOf('MATERIAL') !== -1 || normResolved.indexOf('MATERIAL') !== -1) {
        headers = ['timestamp', 'receivedDate', 'checkingDate', 'grn', 'billNo', 'supplierName', 'itemName', 'style', 'receivedQuantity', 'checkedQuantity', 'passQuantity', 'rejectedQuantity', 'itemRemarks', 'generalRemarks', 'zone', 'inspector', 'id'];
      } else if (isUserSheet) {
        headers = ['userCode', 'username', 'password', 'role', 'location', 'zone', 'restrictions', 'canDownload'];
      } else {
        headers = Object.keys(record);
      }
      sheetHeadersCache.set(resolvedName, { headers: [...headers], timestamp: Date.now() });
      await this.request(`${spreadsheetId}/values/${encodeURIComponent(resolvedName)}!A1?valueInputOption=USER_ENTERED`, {
        method: 'PUT',
        body: JSON.stringify({ values: [headers] })
      });
    } else {
      const normHeaders = headers.map(h => String(h || '').trim().toLowerCase());
      let headersChanged = false;
      
      // Special check for user sheet
      if (isUserSheet && !normHeaders.includes('zone')) {
        headers.push('zone');
        headersChanged = true;
      }
      
      // Dynamic columns healing for other sheets
      for (const key of Object.keys(record)) {
        let hasSynonym = false;
        for (const h of headers) {
          if (areSynonyms(h, key)) {
            hasSynonym = true;
            break;
          }
        }
        if (key && !hasSynonym) {
          headers.push(key);
          headersChanged = true;
        }
      }
      
      if (headersChanged) {
        sheetHeadersCache.set(resolvedName, { headers: [...headers], timestamp: Date.now() });
        await this.request(`${spreadsheetId}/values/${encodeURIComponent(resolvedName)}!A1?valueInputOption=USER_ENTERED`, {
          method: 'PUT',
          body: JSON.stringify({ values: [headers] })
        });
      }
    }

    const row = headers.map(header => {
      const val = resolveSynonymValue(header, record);
      return (val && typeof val === 'object') ? JSON.stringify(val) : (val === undefined ? "" : val);
    });

    await this.request(`${spreadsheetId}/values/${encodeURIComponent(resolvedName)}!A1:append?valueInputOption=USER_ENTERED`, {
      method: 'POST',
      body: JSON.stringify({ values: [row] })
    });

    this.clearSheetCache(sheetName);
    this.clearSheetCache(resolvedName);

    return { success: true };
  },

  async saveBulk(sheetName: string, records: any[]): Promise<{ success: boolean; count: number }> {
    if (localStorage.getItem('BQOS_DEMO_MODE') === 'true') {
      this.saveOfflineBulk(sheetName, records);
      return { success: true, count: records.length };
    }

    if (!records || records.length === 0) return { success: true, count: 0 };
    
    const spreadsheetId = this.getSpreadsheetId();
    if (!spreadsheetId) throw new Error('SPREADSHEET_NOT_FOUND');

    const metadata = await this.getSpreadsheetMetadata(spreadsheetId);
    const resolvedName = this.resolveSynonymSheetNameClient(sheetName, metadata.sheets || [], records[0]);

    await this.ensureSheetExists(resolvedName);

    let headers: string[] = [];
    const cachedHeaders = sheetHeadersCache.get(resolvedName);
    if (cachedHeaders && (Date.now() - cachedHeaders.timestamp < HEADERS_CACHE_TTL) && cachedHeaders.headers.length > 0) {
      headers = [...cachedHeaders.headers];
    } else {
      const existingRows = await this.request(`${spreadsheetId}/values/${encodeURIComponent(resolvedName)}!A1:Z1`).catch(() => ({ values: [] }));
      headers = (existingRows.values && existingRows.values[0]) || [];
      if (headers.length > 0) {
        sheetHeadersCache.set(resolvedName, { headers: [...headers], timestamp: Date.now() });
      }
    }

    const normSheet = sheetName.toUpperCase().replace(/[^A-Z0-9]/g, '');
    const normResolved = resolvedName.toUpperCase().replace(/[^A-Z0-9]/g, '');
    const userSynonyms = ['USERS', 'USER', 'SERVER USERS', 'USERLOGIN DETAILS', 'USERLOGIN', 'USER LOGIN', 'USER_LOGIN', 'USER_LOGIN_DETAILS', 'USERLOGIN_DETAILS', 'SERVER_USERS'];
    const isUserSheet = userSynonyms.includes(normSheet) || userSynonyms.includes(normResolved);

    if (headers.length === 0) {
      if (normSheet.indexOf('MATERIAL') !== -1 || normResolved.indexOf('MATERIAL') !== -1) {
        headers = ['timestamp', 'receivedDate', 'checkingDate', 'grn', 'billNo', 'supplierName', 'materialType', 'itemType', 'itemName', 'uom', 'style', 'receivedQuantity', 'checkedQuantity', 'passQuantity', 'rejectedQuantity', 'itemRemarks', 'generalRemarks', 'zone', 'inspector', 'id'];
      } else if (isUserSheet) {
        headers = ['userCode', 'username', 'password', 'role', 'location', 'zone', 'restrictions', 'canDownload'];
      } else {
        headers = Object.keys(records[0]);
      }
      sheetHeadersCache.set(resolvedName, { headers: [...headers], timestamp: Date.now() });
      await this.request(`${spreadsheetId}/values/${encodeURIComponent(resolvedName)}!A1?valueInputOption=USER_ENTERED`, {
        method: 'PUT',
        body: JSON.stringify({ values: [headers] })
      });
    } else if (isUserSheet) {
      const normHeaders = headers.map(h => String(h || '').trim().toLowerCase());
      if (normHeaders.indexOf('zone') === -1) {
        const nextColChar = String.fromCharCode(65 + headers.length);
        headers.push('zone');
        sheetHeadersCache.set(resolvedName, { headers: [...headers], timestamp: Date.now() });
        await this.request(`${spreadsheetId}/values/${encodeURIComponent(resolvedName)}!${nextColChar}1?valueInputOption=USER_ENTERED`, {
          method: 'PUT',
          body: JSON.stringify({ values: [['zone']] })
        });
      }
    } else if (normSheet.indexOf('MATERIAL') !== -1 || normResolved.indexOf('MATERIAL') !== -1) {
      const normHeaders = headers.map(h => String(h || '').trim().toLowerCase().replace(/[^a-z0-9]/g, ''));
      if (normHeaders.indexOf('itemtype') === -1 && normHeaders.indexOf('itemcategory') === -1) {
        const colIdx = headers.length;
        const nextColChar = colIdx < 26 ? String.fromCharCode(65 + colIdx) : `A${String.fromCharCode(65 + colIdx - 26)}`;
        headers.push('itemType');
        sheetHeadersCache.set(resolvedName, { headers: [...headers], timestamp: Date.now() });
        await this.request(`${spreadsheetId}/values/${encodeURIComponent(resolvedName)}!${nextColChar}1?valueInputOption=USER_ENTERED`, {
          method: 'PUT',
          body: JSON.stringify({ values: [['itemType']] })
        });
      }
      if (normHeaders.indexOf('uom') === -1 && normHeaders.indexOf('unitofmaterial') === -1) {
        const colIdx = headers.length;
        const nextColChar = colIdx < 26 ? String.fromCharCode(65 + colIdx) : `A${String.fromCharCode(65 + colIdx - 26)}`;
        headers.push('uom');
        sheetHeadersCache.set(resolvedName, { headers: [...headers], timestamp: Date.now() });
        await this.request(`${spreadsheetId}/values/${encodeURIComponent(resolvedName)}!${nextColChar}1?valueInputOption=USER_ENTERED`, {
          method: 'PUT',
          body: JSON.stringify({ values: [['uom']] })
        });
      }
    }

    const rows = records.map(record => {
      if (!record.id && !record.workorderNumber) {
        record.id = generateUuid();
      }
      return headers.map(header => {
        const val = resolveSynonymValue(header, record);
        return (val && typeof val === 'object') ? JSON.stringify(val) : (val === undefined ? "" : val);
      });
    });

    await this.request(`${spreadsheetId}/values/${encodeURIComponent(resolvedName)}!A1:append?valueInputOption=USER_ENTERED`, {
      method: 'POST',
      body: JSON.stringify({ values: rows })
    });

    this.clearSheetCache(sheetName);
    this.clearSheetCache(resolvedName);

    return { success: true, count: rows.length };
  },

  async updateData(sheetName: string, record: any): Promise<{ success: boolean }> {
    if (localStorage.getItem('BQOS_DEMO_MODE') === 'true') {
      this.updateOfflineData(sheetName, record);
      return { success: true };
    }

    const spreadsheetId = this.getSpreadsheetId();
    if (!spreadsheetId) throw new Error('SPREADSHEET_NOT_FOUND');

    const metadata = await this.getSpreadsheetMetadata(spreadsheetId);
    const resolvedName = this.resolveSynonymSheetNameClient(sheetName, metadata.sheets || [], record);

    const data = await this.request(`${spreadsheetId}/values/${encodeURIComponent(resolvedName)}!A1:Z5000`);
    if (!data.values || data.values.length === 0) return { success: false };

    const headers: string[] = data.values[0];
    const normHeaders = headers.map(h => String(h || '').toLowerCase().replace(/[^a-z0-9]/g, ''));
    
    let idIdx = normHeaders.indexOf('id');
    let woIdx = normHeaders.indexOf('workordernumber');
    if (woIdx === -1) woIdx = normHeaders.indexOf('workorderno');
    if (woIdx === -1) woIdx = normHeaders.indexOf('wo');
    if (woIdx === -1) woIdx = normHeaders.indexOf('wonum');
    if (woIdx === -1) woIdx = normHeaders.indexOf('wonumber');
    if (woIdx === -1) woIdx = normHeaders.indexOf('workorder');
    let userCodeIdx = normHeaders.indexOf('usercode');
    if (userCodeIdx === -1) userCodeIdx = normHeaders.indexOf('username');

    const isUserSheet = sheetName === 'USERS' || sheetName.toUpperCase().includes('USER') || resolvedName.toUpperCase().includes('USER');

    let matchedRowIndex = -1;

    if (isUserSheet) {
      let userCodeIdx = normHeaders.indexOf('usercode');
      if (userCodeIdx === -1) userCodeIdx = normHeaders.indexOf('code');
      let usernameIdx = normHeaders.indexOf('username');
      if (usernameIdx === -1) usernameIdx = normHeaders.indexOf('name');

      const targetUserCode = String(record.userCode || '').trim().toLowerCase();
      const targetOldUserCode = String(record.oldUserCode || '').trim().toLowerCase();
      const targetUsername = String(record.username || '').trim().toLowerCase();
      const targetOldUsername = String(record.oldUsername || '').trim().toLowerCase();
      const targetId = String(record.id || '').trim().toLowerCase();

      for (let i = 1; i < data.values.length; i++) {
        const row = data.values[i];
        const rowCode = userCodeIdx !== -1 ? String(row[userCodeIdx] || '').trim().toLowerCase() : '';
        const rowName = usernameIdx !== -1 ? String(row[usernameIdx] || '').trim().toLowerCase() : '';
        const rowId = idIdx !== -1 ? String(row[idIdx] || '').trim().toLowerCase() : '';

        // Priority 1: Match by immutable userCode (either old or current)
        if (targetOldUserCode && rowCode && rowCode === targetOldUserCode) {
          matchedRowIndex = i;
          break;
        }
        if (targetUserCode && rowCode && rowCode === targetUserCode) {
          matchedRowIndex = i;
          break;
        }
        // Priority 2: Match by username (prioritize oldUsername if changed)
        if (targetOldUsername && rowName && rowName === targetOldUsername) {
          matchedRowIndex = i;
          break;
        }
        if (targetUsername && rowName && rowName === targetUsername) {
          matchedRowIndex = i;
          break;
        }
        // Priority 3: Match by record.id
        if (targetId && rowId && rowId === targetId) {
          matchedRowIndex = i;
          break;
        }
      }
    } else {
      for (let i = 1; i < data.values.length; i++) {
        const row = data.values[i];
        // 1. Direct ID match if both the cell and record.id are present and non-empty
        if (idIdx !== -1 && record.id && String(row[idIdx] || '').trim() && String(row[idIdx]).trim().toLowerCase() === String(record.id).trim().toLowerCase()) {
          matchedRowIndex = i;
          break;
        }
        // 2. Workorder match: if woIdx exists and record has workorderNumber or wo
        if (woIdx !== -1 && (record.workorderNumber || record.wo)) {
          const targetWo = String(record.workorderNumber || record.wo).trim().toUpperCase();
          if (String(row[woIdx] || '').trim().toUpperCase() === targetWo) {
            matchedRowIndex = i;
            break;
          }
        }
      }
    }

    // Fallback: if no smart match, check general idIdx if available
    if (matchedRowIndex === -1 && idIdx !== -1) {
      const fallbackId = String(record.id || record.workorderNumber || record.wo || record.userCode || '').trim().toUpperCase();
      if (fallbackId) {
        for (let i = 1; i < data.values.length; i++) {
          if (String(data.values[i][idIdx] || '').trim().toUpperCase() === fallbackId) {
            matchedRowIndex = i;
            break;
          }
        }
      }
    }

    if (matchedRowIndex === -1) {
      this.clearSheetCache(sheetName);
      this.clearSheetCache(resolvedName);
      this.updateOfflineData(sheetName, record);
      return await this.saveData(resolvedName, record);
    }

    this.updateOfflineData(sheetName, record);

    const existingRow = data.values[matchedRowIndex] || [];
    const row = headers.map((header, colIdx) => {
      const val = resolveSynonymValue(header, record);
      if (val !== undefined && val !== null) {
        return (typeof val === 'object') ? JSON.stringify(val) : val;
      }
      return existingRow[colIdx] !== undefined ? existingRow[colIdx] : "";
    });

    const excelRow = matchedRowIndex + 1;
    await this.request(`${spreadsheetId}/values/${encodeURIComponent(resolvedName)}!A${excelRow}:Z${excelRow}?valueInputOption=USER_ENTERED`, {
      method: 'PUT',
      body: JSON.stringify({ values: [row] })
    });

    this.clearSheetCache(sheetName);
    this.clearSheetCache(resolvedName);

    return { success: true };
  },

  async deleteData(sheetName: string, id: any): Promise<{ success: boolean }> {
    if (localStorage.getItem('BQOS_DEMO_MODE') === 'true') {
      this.deleteOfflineData(sheetName, id);
      return { success: true };
    }

    const spreadsheetId = this.getSpreadsheetId();
    if (!spreadsheetId) throw new Error('SPREADSHEET_NOT_FOUND');

    const metadata = await this.getSpreadsheetMetadata(spreadsheetId);
    const resolvedName = this.resolveSynonymSheetNameClient(sheetName, metadata.sheets || []);

    const data = await this.request(`${spreadsheetId}/values/${encodeURIComponent(resolvedName)}!A1:Z5000`);
    if (!data.values || data.values.length === 0) return { success: false };

    const headers: string[] = data.values[0];
    
    const normHeaders = headers.map(h => String(h || '').toLowerCase().replace(/[^a-z0-9]/g, ''));
    let idIdx = normHeaders.indexOf('id');
    if (idIdx === -1) idIdx = normHeaders.indexOf('workordernumber');
    if (idIdx === -1) idIdx = normHeaders.indexOf('workorderno');
    if (idIdx === -1) idIdx = normHeaders.indexOf('wo');
    if (idIdx === -1) idIdx = normHeaders.indexOf('wonum');
    if (idIdx === -1) idIdx = normHeaders.indexOf('wonumber');
    if (idIdx === -1) idIdx = normHeaders.indexOf('workorder');
    if (idIdx === -1) idIdx = normHeaders.indexOf('usercode');

    if (idIdx === -1) throw new Error('ID or Code column not found in spreadsheet');

    const filteredValues = [headers];
    let matched = false;

    for (let i = 1; i < data.values.length; i++) {
      if (String(data.values[i][idIdx]) === String(id)) {
        matched = true;
      } else {
        filteredValues.push(data.values[i]);
      }
    }

    if (!matched) return { success: false };

    await this.request(`${spreadsheetId}/values/${encodeURIComponent(resolvedName)}!A1:Z5000:clear`, {
      method: 'POST'
    });

    await this.request(`${spreadsheetId}/values/${encodeURIComponent(resolvedName)}!A1?valueInputOption=USER_ENTERED`, {
      method: 'PUT',
      body: JSON.stringify({ values: filteredValues })
    });

    this.clearSheetCache(sheetName);
    this.clearSheetCache(resolvedName);

    return { success: true };
  },

  async clearAllCustomerComplaints(): Promise<{ success: boolean }> {
    const keys = [
      'bqos_local_sheet_CUSTOMER_COMPLAINTS',
      'bqos_local_sheet_CUSTOMER COMPLAINTS',
      'bqos_local_sheet_CUSTOMER_COMPLAINT',
      'bqos_local_sheet_CUSTOMER COMPLAINT'
    ];
    keys.forEach(k => localStorage.removeItem(k));

    if (localStorage.getItem('BQOS_DEMO_MODE') === 'true') {
      return { success: true };
    }

    const spreadsheetId = this.getSpreadsheetId();
    if (!spreadsheetId) return { success: true };

    try {
      const metadata = await this.getSpreadsheetMetadata(spreadsheetId);
      const defaultHeaders = ['id', 'dateTime', 'customerName', 'style', 'size', 'complaintDetails', 'pcsCount', 'immediateAction', 'rootCause', 'correctiveAction', 'pendingAction', 'effectiveAfterThreeMonths', 'closedOn', 'images', 'status', 'createdBy', 'zone', 'timestamp'];

      for (const sheetObj of (metadata.sheets || [])) {
        const title = sheetObj.properties?.title || '';
        const normTitle = title.toUpperCase().trim();
        if (
          normTitle === 'CUSTOMER_COMPLAINTS' ||
          normTitle === 'CUSTOMER COMPLAINTS' ||
          normTitle === 'CUSTOMER COMPLAINT' ||
          normTitle.startsWith('CUSTOMER_COMPLAINTS - ') ||
          normTitle.startsWith('CUSTOMER COMPLAINTS - ')
        ) {
          await this.request(`${spreadsheetId}/values/${encodeURIComponent(title)}!A1:Z5000:clear`, {
            method: 'POST'
          });
          await this.request(`${spreadsheetId}/values/${encodeURIComponent(title)}!A1?valueInputOption=USER_ENTERED`, {
            method: 'PUT',
            body: JSON.stringify({ values: [defaultHeaders] })
          });
        }
      }
    } catch (err) {
      console.warn("Error clearing customer complaints sheets:", err);
    }

    return { success: true };
  },

  async getSettings(sheetName: string): Promise<any> {
    try {
      const isGlobal = (sheetName === 'GLOBAL' || sheetName === 'SETTINGS');
      
      const spreadsheetId = this.getSpreadsheetId();
      let sheetTitles: string[] = [];
      if (spreadsheetId) {
        try {
          const metadata = await this.getSpreadsheetMetadata(spreadsheetId);
          sheetTitles = (metadata.sheets || []).map((s: any) => String(s.properties?.title || '').trim().toUpperCase());
        } catch (err) {
          console.error("Failed to get spreadsheet metadata in getSettings:", err);
        }
      }

      let targetSheet = isGlobal ? 'SETTINGS' : sheetName;

      if (!isGlobal) {
        // Search in local USERS sheet first
        const users = await this.getData('USERS').catch(() => []);
        const user = users.find(u => String(u.userCode || '').trim() === String(sheetName).trim() || String(u.username || '').trim() === String(sheetName).trim());
        if (user) {
          const uSheetName = String(sheetName || '').trim().toUpperCase();
          const uUsername = String(user.username || '').trim().toUpperCase();
          const hasUserSheet = sheetTitles.includes(uSheetName) || (user.username && sheetTitles.includes(uUsername));

          if (hasUserSheet) {
            targetSheet = sheetTitles.includes(uSheetName) ? sheetName : user.username;
          } else {
            const rawSettings = user.userSettings || user.settings;
            if (rawSettings) {
              try {
                const val = typeof rawSettings === 'string' ? JSON.parse(rawSettings) : rawSettings;
                if (val && typeof val === 'object' && Object.keys(val).length > 0) {
                  return val;
                }
              } catch (pErr) {
                console.error("Error parsing user.settings from local users:", pErr);
              }
            }

            // Fallback: Check if there are zone-specific settings
            const userZone = user.location || user.zone;
            if (userZone && userZone !== 'ALL' && userZone !== 'SYSTEM') {
              const zonedSettings = await this.getSettings('SETTINGS - ' + userZone.toUpperCase()).catch(() => null);
              if (zonedSettings) return zonedSettings;
            }
          }
        }
      }

      const records = await this.getData(targetSheet).catch(() => []);
      const categories = ['ZONE', 'SUPPLIER', 'ITEMS', 'COLOR', 'DEFECTS', 'WORKERS', 'MACHINE', 'OPERATION', 'SIZE', 'CUPSIZE', 'UNIT', 'LINE', 'STYLE_NAME'];
      const settings: any = {};
      categories.forEach(cat => settings[cat] = []);
      
      const ALIASES = {
        ZONE: ['ZONE', 'ZONES'],
        SUPPLIER: ['SUPPLIER', 'SUPPLIERS', 'SUPPLIER NAME', 'SUPPLIER NAMES'],
        ITEMS: ['ITEMS', 'ITEM', 'ITEM NAME', 'ITEM NAMES'],
        COLOR: ['COLOR', 'COLORS', 'COLOUR', 'COLOURS'],
        DEFECTS: ['DEFECTS', 'DEFECT', 'DEFECT NAME', 'DEFECT NAMES'],
        WORKERS: ['WORKERS', 'WORKER', 'WORKER NAME', 'WORKER NAMES'],
        MACHINE: ['MACHINE', 'MACHINES', 'MACHINE NAME', 'MACHINE NAMES'],
        OPERATION: ['OPERATION', 'OPERATIONS', 'OPERATION NAME', 'OPERATION NAMES'],
        SIZE: ['SIZE', 'SIZES', 'SIZE RANGE', 'SIZE RANGES'],
        CUPSIZE: ['CUPSIZE', 'CUPSIZES', 'CUP', 'CUPS'],
        UNIT: ['UNIT', 'UNITS'],
        LINE: ['LINE', 'LINES'],
        STYLE_NAME: ['STYLE NAME', 'STYLE_NAME', 'STYLE NAMES', 'STYLE_NAMES', 'STYLE', 'STYLES']
      };

      records.forEach(row => {
        categories.forEach(cat => {
          const aliases = ALIASES[cat as keyof typeof ALIASES] || [cat];
          let foundVal = undefined;
          
          for (const alias of aliases) {
            for (const rowKey of Object.keys(row)) {
              if (rowKey.toUpperCase().trim() === alias.toUpperCase()) {
                foundVal = row[rowKey];
                break;
              }
            }
            if (foundVal !== undefined) break;
          }
          
          if (foundVal !== undefined && foundVal !== null && foundVal !== "") {
            settings[cat].push(foundVal);
          }
        });
      });

      let finalSettings = settings;
      if (!isGlobal) {
        const globalSettings = await this.getSettings('SETTINGS').catch(() => ({}));
        categories.forEach(cat => {
          if (!settings[cat] || settings[cat].length === 0) {
            settings[cat] = globalSettings[cat] || [];
          }
        });
        finalSettings = settings;
      } else {
        const isEmpty = Object.values(settings).every((arr: any) => arr.length === 0);
        if (isEmpty) {
          finalSettings = { ...DEFAULT_SETTINGS };
        }
      }

       try {
        const zoneRows = await this.getData('ZONE').catch(() => []);
        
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

        const validZoneRows = zoneRows.filter((r: any) => {
          let z = String(r.zone || '').trim().toUpperCase();
          if (z.startsWith('ZMAP-')) {
            z = zoneIdToNameMap.get(z) || z;
          }
          return z && !z.startsWith('ZMAP-');
        });

        const dynamicZones = Array.from(
          new Set(
            validZoneRows.map((r: any) => {
              let z = String(r.zone || '').trim().toUpperCase();
              if (z.startsWith('ZMAP-')) {
                z = zoneIdToNameMap.get(z) || z;
              }
              return z;
            }).filter(z => z && !z.startsWith('ZMAP-'))
          )
        );

        const dynamicUnits = Array.from(
          new Set(
            validZoneRows
              .filter((r: any) => String(r.unit || '').trim())
              .map((r: any) => String(r.unit || '').trim().toUpperCase())
              .filter(Boolean)
          )
        );

        finalSettings = {
          ...finalSettings as any,
          ZONE: dynamicZones.length > 0 ? (dynamicZones as string[]) : (finalSettings.ZONE && finalSettings.ZONE.length > 0 ? finalSettings.ZONE : []),
          ZONES: dynamicZones.length > 0 ? (dynamicZones as string[]) : (finalSettings.ZONES && finalSettings.ZONES.length > 0 ? finalSettings.ZONES : []),
          UNIT: dynamicUnits.length > 0 ? (dynamicUnits as string[]) : (finalSettings.UNIT && finalSettings.UNIT.length > 0 ? finalSettings.UNIT : []),
          UNITS: dynamicUnits.length > 0 ? (dynamicUnits as string[]) : (finalSettings.UNITS && finalSettings.UNITS.length > 0 ? finalSettings.UNITS : [])
        };
      } catch (zoneErr) {
        console.error("Failed to load dynamic zones/units:", zoneErr);
      }

      return finalSettings;
    } catch (e) {
      if (sheetName !== 'SETTINGS' && sheetName !== 'GLOBAL') {
        return await this.getSettings('SETTINGS');
      }
      
      let fallback: any = { ...DEFAULT_SETTINGS };
      try {
        const zoneRows = await this.getData('ZONE').catch(() => []);
        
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

        const validZoneRows = zoneRows.filter((r: any) => {
          let z = String(r.zone || '').trim().toUpperCase();
          if (z.startsWith('ZMAP-')) {
            z = zoneIdToNameMap.get(z) || z;
          }
          return z && !z.startsWith('ZMAP-');
        });

        const dynamicZones = Array.from(
          new Set(
            validZoneRows.map((r: any) => {
              let z = String(r.zone || '').trim().toUpperCase();
              if (z.startsWith('ZMAP-')) {
                z = zoneIdToNameMap.get(z) || z;
              }
              return z;
            }).filter(z => z && !z.startsWith('ZMAP-'))
          )
        );

        const dynamicUnits = Array.from(
          new Set(
            validZoneRows
              .filter((r: any) => String(r.unit || '').trim())
              .map((r: any) => String(r.unit || '').trim().toUpperCase())
              .filter(Boolean)
          )
        );

        fallback = {
          ...fallback as any,
          ZONE: dynamicZones.length > 0 ? (dynamicZones as string[]) : (fallback.ZONE && fallback.ZONE.length > 0 ? fallback.ZONE : []),
          ZONES: dynamicZones.length > 0 ? (dynamicZones as string[]) : (fallback.ZONES && fallback.ZONES.length > 0 ? fallback.ZONES : []),
          UNIT: dynamicUnits.length > 0 ? (dynamicUnits as string[]) : (fallback.UNIT && fallback.UNIT.length > 0 ? fallback.UNIT : []),
          UNITS: dynamicUnits.length > 0 ? (dynamicUnits as string[]) : (fallback.UNITS && fallback.UNITS.length > 0 ? fallback.UNITS : [])
        };
      } catch (zErr) {}
      return fallback;
    }
  },

  async saveSettings(sheetName: string, settings: any): Promise<{ success: boolean }> {
    const isGlobal = (sheetName === 'GLOBAL' || sheetName === 'SETTINGS');

    if (localStorage.getItem('BQOS_DEMO_MODE') === 'true') {
      if (!isGlobal) {
        const localUsers = await this.getData('USERS').catch(() => []);
        let found = false;
        localUsers.forEach((u: any) => {
          if (u.userCode === sheetName || u.username === sheetName) {
            u.settings = typeof settings === 'string' ? settings : JSON.stringify(settings);
            found = true;
          }
        });
        if (found) {
          localStorage.setItem('bqos_local_sheet_USERS', JSON.stringify(localUsers));
        }

        // Also save to separate local sheet for the user
        const categories = ['ZONE', 'SUPPLIER', 'ITEMS', 'COLOR', 'DEFECTS', 'WORKERS', 'MACHINE', 'OPERATION', 'SIZE', 'CUPSIZE', 'UNIT', 'LINE', 'STYLE_NAME'];
        let maxLen = 0;
        categories.forEach(cat => {
          if (settings[cat] && settings[cat].length > maxLen) maxLen = settings[cat].length;
        });

        const records: any[] = [];
        for (let i = 0; i < maxLen; i++) {
          const record: any = {};
          categories.forEach(cat => {
            const list = settings[cat];
            const val = list && list[i];
            record[cat] = val !== undefined && val !== null ? val : "";
          });
          records.push(record);
        }
        localStorage.setItem(`bqos_local_sheet_${sheetName.toUpperCase()}`, JSON.stringify(records));
        return { success: true };
      }

      const categories = ['ZONE', 'SUPPLIER', 'ITEMS', 'COLOR', 'DEFECTS', 'WORKERS', 'MACHINE', 'OPERATION', 'SIZE', 'CUPSIZE', 'UNIT', 'LINE', 'STYLE_NAME'];
      let maxLen = 0;
      categories.forEach(cat => {
        if (settings[cat] && settings[cat].length > maxLen) maxLen = settings[cat].length;
      });

      const records: any[] = [];
      for (let i = 0; i < maxLen; i++) {
        const record: any = {};
        categories.forEach(cat => {
          const list = settings[cat];
          const val = list && list[i];
          record[cat] = val !== undefined && val !== null ? val : "";
        });
        records.push(record);
      }
      localStorage.setItem(`bqos_local_sheet_SETTINGS`, JSON.stringify(records));
      return { success: true };
    }

    if (!isGlobal) {
      // 1. Save locally to USERS row as fallback/compatibility
      try {
        const users = await this.getData('USERS');
        const user = users.find(u => String(u.userCode || '').trim() === String(sheetName).trim() || String(u.username || '').trim() === String(sheetName).trim());
        if (user) {
          user.userSettings = typeof settings === 'string' ? JSON.parse(settings) : settings;
          user.settings = typeof settings === 'string' ? settings : JSON.stringify(settings);
          await this.updateData('USERS', user);
        }
      } catch (e) {
        console.warn("Failed to update fallback USERS settings cell:", e);
      }

      // 2. Feed directly to the dedicated sheet for this user!
      const targetSheetName = sheetName;
      const spreadsheetId = this.getSpreadsheetId();
      if (!spreadsheetId) throw new Error('SPREADSHEET_NOT_FOUND');

      await this.ensureSheetExists(targetSheetName);

      const categories = ['ZONE', 'SUPPLIER', 'ITEMS', 'COLOR', 'DEFECTS', 'WORKERS', 'MACHINE', 'OPERATION', 'SIZE', 'CUPSIZE', 'UNIT', 'LINE', 'STYLE_NAME'];

      let maxLen = 0;
      categories.forEach(cat => {
        if (settings[cat] && settings[cat].length > maxLen) maxLen = settings[cat].length;
      });

      const rows = [categories];
      for (let i = 0; i < maxLen; i++) {
         const row = categories.map(cat => {
           const val = settings[cat] && settings[cat][i];
           return val !== undefined && val !== null ? val : "";
         });
         rows.push(row);
      }

      await this.request(`${spreadsheetId}/values/${encodeURIComponent(targetSheetName)}!A1:Z5000:clear`, {
        method: 'POST'
      });

      await this.request(`${spreadsheetId}/values/${encodeURIComponent(targetSheetName)}!A1?valueInputOption=USER_ENTERED`, {
        method: 'PUT',
        body: JSON.stringify({ values: rows })
      });

      return { success: true };
    }

    const spreadsheetId = this.getSpreadsheetId();
    if (!spreadsheetId) throw new Error('SPREADSHEET_NOT_FOUND');

    await this.ensureSheetExists('SETTINGS');

    const categories = ['ZONE', 'SUPPLIER', 'ITEMS', 'COLOR', 'DEFECTS', 'WORKERS', 'MACHINE', 'OPERATION', 'SIZE', 'CUPSIZE', 'UNIT', 'LINE', 'STYLE_NAME'];

    let maxLen = 0;
    categories.forEach(cat => {
      if (settings[cat] && settings[cat].length > maxLen) maxLen = settings[cat].length;
    });

    const rows = [categories];
    for (let i = 0; i < maxLen; i++) {
       const row = categories.map(cat => {
         const val = settings[cat] && settings[cat][i];
         return val !== undefined && val !== null ? val : "";
       });
       rows.push(row);
    }

    await this.request(`${spreadsheetId}/values/SETTINGS!A1:Z5000:clear`, {
      method: 'POST'
    });

    await this.request(`${spreadsheetId}/values/SETTINGS!A1?valueInputOption=USER_ENTERED`, {
      method: 'PUT',
      body: JSON.stringify({ values: rows })
    });

    return { success: true };
  },

  async uploadFileToDrive(file: File, customName?: string): Promise<string> {
    const accessToken = getAccessToken();
    if (!accessToken) throw new Error('Authorization required to upload to Google Drive.');

    const name = customName || file.name;
    const metadata = {
      name: name,
      mimeType: file.type || 'application/octet-stream'
    };

    const form = new FormData();
    form.append('metadata', new Blob([JSON.stringify(metadata)], { type: 'application/json' }));
    form.append('file', file);

    const uploadUrl = 'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name,webViewLink,webContentLink';
    const res = await fetch(uploadUrl, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${accessToken}`
      },
      body: form
    });

    if (!res.ok) {
      const errText = await res.text();
      throw new Error(`Google Drive upload failed: ${errText}`);
    }

    const resJson = await res.json();
    const fileId = resJson.id;

    // Set permissions to reader for anyone (optional/graceful)
    try {
      await fetch(`https://www.googleapis.com/drive/v3/files/${fileId}/permissions`, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${accessToken}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          role: 'reader',
          type: 'anyone'
        })
      });
    } catch (permErr) {
      console.warn("Failed to set public reader permission on Drive file:", permErr);
    }

    return resJson.webViewLink || `https://drive.google.com/file/d/${fileId}/view`;
  },

  async uploadSOPFileToDrive(fileBlob: Blob, fileName: string, category: string): Promise<{ success: boolean; url: string; name: string; id: string; downloadUrl: string }> {
    const accessToken = getAccessToken();
    if (!accessToken) throw new Error('Authorization required to upload to Google Drive.');

    // Helper to query folders in Drive
    const findFolder = async (name: string, parentId?: string): Promise<string | null> => {
      let q = `name = '${name.replace(/'/g, "\\'")}' and mimeType = 'application/vnd.google-apps.folder' and trashed = false`;
      if (parentId) {
        q += ` and '${parentId}' in parents`;
      }
      const url = `https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(q)}&fields=files(id)`;
      const res = await fetch(url, {
        headers: { 'Authorization': `Bearer ${accessToken}` }
      });
      if (res.ok) {
        const data = await res.json();
        if (data.files && data.files.length > 0) {
          return data.files[0].id;
        }
      }
      return null;
    };

    // Helper to create a folder in Drive
    const createFolder = async (name: string, parentId?: string): Promise<string> => {
      const metadata: any = {
        name: name,
        mimeType: 'application/vnd.google-apps.folder'
      };
      if (parentId) {
        metadata.parents = [parentId];
      }
      const res = await fetch('https://www.googleapis.com/drive/v3/files?fields=id', {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${accessToken}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify(metadata)
      });
      if (!res.ok) {
        const errText = await res.text();
        throw new Error(`Failed to create Drive folder: ${errText}`);
      }
      const data = await res.json();
      return data.id;
    };

    // 1. Find or create the main "Blossom Quality Documents" folder
    const mainFolderName = "Blossom Quality Documents";
    let mainFolderId = await findFolder(mainFolderName);
    if (!mainFolderId) {
      mainFolderId = await createFolder(mainFolderName);
    }

    // 2. Resolve subfolder category
    const subFolderName = category || "Others";
    const standardCategories: Record<string, string> = {
      "SOP": "SOP",
      "SUPPLIER AUDIT": "Inspection Reports",
      "CHANNEL PARTNER AUDIT": "Inspection Reports",
      "SHOP AUDIT": "Inspection Reports",
      "OTHER AUDITS": "Others",
      "INSPECTION REPORTS": "Inspection Reports",
      "SPECIFICATIONS": "Specifications",
      "TEST REPORTS": "Test Reports",
      "LAB REPORTS": "Lab Reports",
      "WORK INSTRUCTIONS": "Work Instructions",
      "DRAWINGS": "Drawings",
      "QUALITY MANUALS": "Quality Manuals",
      "OTHERS": "Others",
      "OTHER": "Others"
    };
    const resolvedFolder = standardCategories[subFolderName.toUpperCase()] || subFolderName;

    // 3. Find or create the category folder inside the main folder
    let subFolderId = await findFolder(resolvedFolder, mainFolderId);
    if (!subFolderId) {
      subFolderId = await createFolder(resolvedFolder, mainFolderId);
    }

    // 4. Upload the file to the subFolder
    const metadata = {
      name: fileName,
      mimeType: fileBlob.type || 'application/pdf',
      parents: [subFolderId]
    };

    const form = new FormData();
    form.append('metadata', new Blob([JSON.stringify(metadata)], { type: 'application/json' }));
    form.append('file', fileBlob);

    const uploadUrl = 'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name,webViewLink,webContentLink';
    const res = await fetch(uploadUrl, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${accessToken}`
      },
      body: form
    });

    if (!res.ok) {
      const errText = await res.text();
      throw new Error(`Google Drive upload failed: ${errText}`);
    }

    const resJson = await res.json();
    const fileId = resJson.id;

    // 5. Set sharing permissions so anyone with the link can view
    try {
      await fetch(`https://www.googleapis.com/drive/v3/files/${fileId}/permissions`, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${accessToken}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          role: 'reader',
          type: 'anyone'
        })
      });
    } catch (permErr) {
      console.warn("Failed to set public reader permission on Drive file:", permErr);
    }

    const webUrl = resJson.webViewLink || `https://drive.google.com/file/d/${fileId}/view`;
    return {
      success: true,
      url: webUrl,
      name: fileName,
      id: fileId,
      downloadUrl: `https://drive.google.com/uc?export=download&id=${fileId}`
    };
  }
};
