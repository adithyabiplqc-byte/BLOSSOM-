const DEFAULT_SHEETS_URL = "https://script.google.com/macros/s/AKfycbzHWMlDOvJ5mr_Urd76OXEt3Wbhz2klk3rXDINtPOoctWJGdiUgLm68abhsBOeYqafC9w/exec";
const DEFAULT_DRIVE_URL = "https://script.google.com/macros/s/AKfycbyKWMLBVEs8L_5K-j4COuyNUGxngjs0NlG2Um3RuXwZZmIM5-lAof3sEfONj581y-lJ/exec";

export const handler = async (event: any) => {
  const headers = {
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS'
  };

  if (event.httpMethod === 'OPTIONS') {
    return { statusCode: 200, headers, body: '' };
  }

  const envUrl = process.env.VITE_GAS_URL || process.env.GAS_URL;
  const gasUrl = (envUrl && !envUrl.includes("AKfycbwK") && !envUrl.includes("AKfycbwD3") && !envUrl.includes("AKfycbzbw") && !envUrl.includes("REPLACE_WITH")) ? envUrl : DEFAULT_SHEETS_URL;
  const envDriveUrl = process.env.VITE_GAS_DRIVE_URL || process.env.GAS_DRIVE_URL;
  const gasDriveUrl = (envDriveUrl && !envDriveUrl.includes("AKfycbwK") && !envDriveUrl.includes("REPLACE_WITH")) ? envDriveUrl : DEFAULT_DRIVE_URL;

  return {
    statusCode: 200,
    headers,
    body: JSON.stringify({
      hasGasUrl: true,
      isPermanent: true,
      gasUrl,
      gasDriveUrl,
      spreadsheetId: process.env.GOOGLE_SHEETS_ID || "BOUND_TO_SCRIPT",
      source: "netlify"
    })
  };
};
