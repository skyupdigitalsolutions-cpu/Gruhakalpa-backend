// Bank statement import parser.
//
// Takes a raw 2-D grid of cell values (from a CSV or an XLSX sheet, read on the
// frontend with SheetJS) and turns it into clean BankStatement records.
//
// Template columns (matches the society's Excel day book):
//   SL.No | DATE | DESCREPTION | MODE OF PAYMENT | HEAD OF ACCOUNT | BANK |
//   CREDIT(CASH IN) | DEBIT(CASH OUT)Bank | CLOSING BALANCE | Transaction ID's
//
// - SL.No and CLOSING BALANCE are NOT imported: serial numbers are generated and
//   the running balance is recalculated by the server.
// - An "OPENING BALANCE" row (plus the bank rows directly under it that have no
//   date) is detected and returned separately so it can optionally be applied to
//   the opening-balance record.

const VALID_BANKS = ["Apex", "HDFC", "Cash", "BDCC"];
const VALID_MODES = ["Cash", "Online", "UPI", "Cheque", "Netbanking", "DD", "NEFT/RTGS"];

// Keep in sync with HEAD_OF_ACCOUNTS in the frontend BankStatement.js.
const HEAD_OF_ACCOUNTS = [
  "Cash Withdrawal", "Staff Salary", "Office Rent", "Water Bill", "Electricity Bill",
  "Assets", "Telephone & Communications", "Pantry Expenses", "Travel Allowance",
  "Site Advance", "Site Advance Refund", "Membership Fee", "Membership Fee Refund",
  "Fixed Deposit Booking", "Fixed Deposit Interest", "Bank Charges",
  "Office Cleaning Charges", "TDS Payments", "Developer Payments", "Software Expenses",
  "Cash Deposits", "FD From Member", "RD From Member", "Postal Charges",
  "Old Office Advance Returned", "Test Payment", "Pooja Items Expenses", "Stationery",
  "Internal Transfer", "Fixed Deposit Returned/Renewed", "Printing Charges",
  "Miscellaneous Exp", "Meeting Expenses", "Audit Fees", "IT Filing Fees",
  "GBM Expenditure", "Repair Charges", "Insurance", "Cheque Bouncing", "DTDC Charges",
  "RD Refund", "Members RD Interest Paid", "FD Refund", "Members FD Interest Paid",
  "Members RD Principal Amount Refund", "Members Loan", "FD Refund With Interest",
  "Courier Charges", "Members FD Principal Amount Refund",
  "Co-operative Department Charges",
];

// Lowercase, letters + digits only. "CREDIT(CASH IN)" -> "creditcashin"
const key = (v) => String(v ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");

const isBlank = (v) => v === null || v === undefined || String(v).trim() === "";

// ---------- Header mapping ----------

// Template column order — used as a positional fallback when a header cell is
// blank (e.g. the 25-26 sheet has an empty header above the CREDIT column).
const TEMPLATE_ORDER = [
  "serialNo", "date", "description", "modeOfPayment", "headOfAccount",
  "bank", "credit", "debit", "closingBalance", "transactionId",
];

const FIELD_LABELS = {
  serialNo: "SL.No",
  date: "DATE",
  description: "DESCREPTION",
  modeOfPayment: "MODE OF PAYMENT",
  headOfAccount: "HEAD OF ACCOUNT",
  bank: "BANK",
  credit: "CREDIT(CASH IN)",
  debit: "DEBIT(CASH OUT)Bank",
  closingBalance: "CLOSING BALANCE",
  transactionId: "Transaction ID's",
};

const HEADER_ALIASES = {
  serialNo: ["slno", "sno", "serialno", "srno", "sl"],
  date: ["date", "txndate", "transactiondate", "valuedate"],
  description: ["description", "descreption", "descripton", "narration", "particulars", "name"],
  modeOfPayment: ["modeofpayment", "mode", "paymentmode", "modeofpaymnet"],
  headOfAccount: ["headofaccount", "headofaccounts", "head", "accounthead"],
  bank: ["bank", "bankname"],
  credit: ["credit", "creditcashin", "cashin", "deposit", "cr"],
  debit: ["debit", "debitcashout", "debitcashoutbank", "cashout", "withdrawal", "dr"],
  closingBalance: ["closingbalance", "balance", "runningbalance"],
  transactionId: ["transactionid", "transactionids", "txnid", "utr", "utrno", "referenceno", "refno", "chequeno"],
};

const fieldForHeader = (cell) => {
  const k = key(cell);
  if (!k) return null;
  for (const [field, aliases] of Object.entries(HEADER_ALIASES)) {
    if (aliases.includes(k)) return field;
  }
  if (k.startsWith("credit")) return "credit";
  if (k.startsWith("debit")) return "debit";
  if (k.startsWith("transactionid") || k.startsWith("txnid")) return "transactionId";
  if (k.startsWith("closingbalance")) return "closingBalance";
  return null;
};

// Find the header row in the first 15 rows and map field -> column index.
const mapHeaders = (grid) => {
  const limit = Math.min(grid.length, 15);
  for (let r = 0; r < limit; r++) {
    const row = grid[r] || [];
    const map = {};
    row.forEach((cell, c) => {
      const f = fieldForHeader(cell);
      if (f && map[f] === undefined) map[f] = c;
    });
    if (Object.keys(map).length >= 4) {
      const warnings = [];
      // Positional fallback for blank header cells at the template position.
      const used = new Set(Object.values(map));
      TEMPLATE_ORDER.forEach((f, pos) => {
        if (map[f] === undefined && !used.has(pos) && pos < row.length && isBlank(row[pos])) {
          map[f] = pos;
          used.add(pos);
          warnings.push(
            `Column ${colLetter(pos)} has no header — treated as "${FIELD_LABELS[f]}" (template position).`,
          );
        }
      });
      return { headerIndex: r, map, warnings };
    }
  }
  return null;
};

const colLetter = (i) => {
  let s = "";
  let n = i + 1;
  while (n > 0) {
    const m = (n - 1) % 26;
    s = String.fromCharCode(65 + m) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
};

// ---------- Value normalisers ----------

const BANK_MAP = {
  apex: "Apex", apexbank: "Apex",
  hdfc: "HDFC", hdfcbank: "HDFC",
  bdcc: "BDCC", bdccbank: "BDCC",
  cash: "Cash", cashinhand: "Cash", cashbook: "Cash", pettycash: "Cash",
};
const normBank = (v) => {
  if (isBlank(v)) return null;
  return BANK_MAP[key(v)] || BANK_MAP[key(v).replace(/bank$/, "")] || undefined;
};

const MODE_MAP = {
  cash: "Cash",
  online: "Online", imps: "Online",
  upi: "UPI", gpay: "UPI", phonepe: "UPI",
  cheque: "Cheque", chq: "Cheque", check: "Cheque",
  netbanking: "Netbanking", internetbanking: "Netbanking",
  dd: "DD", demanddraft: "DD",
  neft: "NEFT/RTGS", rtgs: "NEFT/RTGS", neftrtgs: "NEFT/RTGS",
};
const normMode = (v) => (isBlank(v) ? null : MODE_MAP[key(v)] || undefined);

const HEAD_MAP = HEAD_OF_ACCOUNTS.reduce((m, h) => ((m[key(h)] = h), m), {});
// Known spelling variants seen in the society's Excel books.
HEAD_MAP[key("Audit Feez")] = "Audit Fees";
HEAD_MAP[key("Miscellaneous Expenses")] = "Miscellaneous Exp";

const normHead = (v) => {
  if (isBlank(v)) return { value: "", known: true };
  const canonical = HEAD_MAP[key(v)];
  if (canonical) return { value: canonical, known: true };
  return { value: String(v).trim().replace(/\s+/g, " "), known: false };
};

// Amount: numbers, or strings like "1,50,000.00", "₹ 2500", "Rs.500".
const parseAmount = (v) => {
  if (isBlank(v)) return { value: 0, ok: true };
  if (typeof v === "number") return { value: Math.round(v * 100) / 100, ok: Number.isFinite(v) };
  // Strip currency marks, commas, spaces and any non-ASCII junk (e.g. a "₹"
  // mangled by a non-UTF-8 CSV export).
  const s = String(v).replace(/rs\.?|inr|[,\s]|[^\x00-\x7F]/gi, "");
  if (s === "" || s === "-") return { value: 0, ok: true };
  const n = Number(s);
  if (!Number.isFinite(n)) return { value: 0, ok: false };
  return { value: Math.round(n * 100) / 100, ok: true };
};

// Transaction id: keep as text; strip the leading "," or "'" Excel users add to
// stop long numbers turning into 4.09E+11.
const normTxn = (v) => {
  if (isBlank(v)) return { value: "", sci: false };
  let s = typeof v === "number" ? String(v) : String(v);
  s = s.trim().replace(/^[,'`\s]+/, "").replace(/[,\s]+$/, "");
  const sci = /^\d+(\.\d+)?e\+?\d+$/i.test(s);
  return { value: s, sci };
};

// ---------- Dates ----------

const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, sept: 9, oct: 10, nov: 11, dec: 12 };
const pad = (n) => String(n).padStart(2, "0");
const fullYear = (y) => (y < 100 ? 2000 + y : y);

const validYMD = (y, m, d) => {
  if (!y || !m || !d || m < 1 || m > 12 || d < 1 || y < 1990 || y > 2100) return null;
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return null;
  return `${y}-${pad(m)}-${pad(d)}`;
};

const NUMERIC_DATE = /^(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{2,4})$/;

// Decide day-first vs month-first for the whole file (never per row).
const detectDateOrder = (values) => {
  let dayFirst = false;
  let monthFirst = false;
  for (const v of values) {
    if (typeof v !== "string") continue;
    const m = v.trim().split(/[ T]/)[0].match(NUMERIC_DATE);
    if (!m) continue;
    if (Number(m[1]) > 12) dayFirst = true;
    if (Number(m[2]) > 12) monthFirst = true;
  }
  if (monthFirst && !dayFirst) return "MDY";
  return "DMY"; // Indian default
};

// Returns "YYYY-MM-DD" or null. Never passes dd-mm-yyyy into new Date().
const parseDate = (v, order) => {
  if (isBlank(v)) return null;
  if (typeof v === "number") {
    // Excel serial date (1 = 1900-01-01). 25569 = 1970-01-01.
    if (v < 20000 || v > 80000) return null;
    const dt = new Date(Math.round((v - 25569) * 86400000));
    return validYMD(dt.getUTCFullYear(), dt.getUTCMonth() + 1, dt.getUTCDate());
  }
  const s = String(v).trim();
  let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/); // ISO (time part ignored)
  if (m) return validYMD(+m[1], +m[2], +m[3]);
  const datePart = s.split(/[ T]/)[0];
  m = datePart.match(NUMERIC_DATE);
  if (m) {
    const a = +m[1];
    const b = +m[2];
    const y = fullYear(+m[3]);
    return order === "MDY" ? validYMD(y, a, b) : validYMD(y, b, a);
  }
  m = s.match(/^(\d{1,2})[\s\-\/.]+([A-Za-z]{3,9})[\s\-\/.,]+(\d{2,4})$/); // 01-Apr-2024
  if (m) {
    const mon = MONTHS[m[2].toLowerCase().slice(0, 3)];
    return mon ? validYMD(fullYear(+m[3]), mon, +m[1]) : null;
  }
  if (/^\d+(\.\d+)?$/.test(s)) return parseDate(Number(s), order); // serial as text
  return null;
};

// ---------- Main ----------

/**
 * @param {Array<Array<any>>} grid  rows of cell values
 * @param {number} rowOffset        0-based sheet row of grid[0] (for row numbers)
 */
const parseStatementGrid = (grid, rowOffset = 0) => {
  const result = {
    fatal: null,
    headerRow: null,
    columns: [],
    warnings: [],
    dateFormat: "DMY",
    opening: null, // { date, balances: { Apex: n, ... } }
    rows: [],
    fileClosingBalance: null,
  };

  if (!Array.isArray(grid) || grid.length === 0) {
    result.fatal = "The file is empty.";
    return result;
  }

  const header = mapHeaders(grid);
  if (!header) {
    result.fatal =
      "Could not find the header row. Expected columns: " +
      TEMPLATE_ORDER.map((f) => FIELD_LABELS[f]).join(", ");
    return result;
  }
  const { headerIndex, map } = header;
  result.headerRow = headerIndex + rowOffset + 1;
  result.warnings.push(...header.warnings);

  const missing = ["date", "bank"].filter((f) => map[f] === undefined);
  if (map.credit === undefined && map.debit === undefined) missing.push("credit", "debit");
  if (missing.length) {
    result.fatal = `Missing required column(s): ${missing.map((f) => FIELD_LABELS[f]).join(", ")}`;
    return result;
  }

  const headerRowCells = grid[headerIndex] || [];
  result.columns = TEMPLATE_ORDER.map((f) => ({
    field: f,
    label: FIELD_LABELS[f],
    column: map[f] !== undefined ? colLetter(map[f]) : null,
    fileHeader: map[f] !== undefined ? String(headerRowCells[map[f]] ?? "").trim() : null,
    imported: !["serialNo", "closingBalance"].includes(f),
  }));

  const get = (row, f) => (map[f] === undefined ? null : row[map[f]]);

  const dataRows = grid.slice(headerIndex + 1);
  result.dateFormat = detectDateOrder(dataRows.map((r) => get(r || [], "date")));

  let inOpening = false;
  let openingDate = null;

  dataRows.forEach((rawRow, i) => {
    const row = rawRow || [];
    const rowNumber = headerIndex + 1 + i + rowOffset + 1;

    const rawDate = get(row, "date");
    const rawDesc = get(row, "description");
    const rawBank = get(row, "bank");
    const rawCredit = get(row, "credit");
    const rawDebit = get(row, "debit");
    const rawClosing = get(row, "closingBalance");
    const rawTxn = get(row, "transactionId");
    const rawMode = get(row, "modeOfPayment");
    const rawHead = get(row, "headOfAccount");

    // Closing balance is only read for the opening block and the file total check
    // (formula errors like "#VALUE!" are treated as empty).
    const closingParsed = parseAmount(rawClosing);
    const closingVal = !isBlank(rawClosing) && closingParsed.ok ? closingParsed.value : null;

    const desc = isBlank(rawDesc) ? "" : String(rawDesc).trim().replace(/\s+/g, " ");

    // ---- Opening balance block ----
    if (/^opening\s*balance$/i.test(desc)) {
      inOpening = true;
      openingDate = parseDate(rawDate, result.dateFormat);
      result.opening = { date: openingDate, balances: {}, rows: [] };
    }
    if (inOpening) {
      const isFirst = /^opening\s*balance$/i.test(desc);
      const continuation =
        !isFirst && isBlank(rawDate) && desc === "" && !isBlank(rawBank);
      if (isFirst || continuation) {
        const bank = normBank(rawBank);
        const credit = parseAmount(rawCredit);
        const amount = closingVal !== null ? closingVal : credit.value;
        if (bank) {
          result.opening.balances[bank] = Math.round(amount * 100) / 100;
          result.opening.rows.push(rowNumber);
        } else {
          result.warnings.push(`Row ${rowNumber}: opening balance bank "${rawBank ?? ""}" not recognised — ignored.`);
        }
        return;
      }
      inOpening = false;
    }

    const credit = parseAmount(rawCredit);
    const debit = parseAmount(rawDebit);
    const txn = normTxn(rawTxn);

    // Completely blank (or only SL.No filled) — ignore silently.
    if (
      isBlank(rawDate) && desc === "" && isBlank(rawBank) && !credit.value && !debit.value &&
      txn.value === "" && isBlank(rawMode) && isBlank(rawHead)
    ) {
      return;
    }

    // Closing balance of the LAST data row = the file's final combined balance.
    // null when that cell is empty or a formula error (#VALUE!) — check skipped.
    result.fileClosingBalance = closingVal;

    const out = {
      rowNumber,
      status: "ok",
      errors: [],
      warnings: [],
      record: null,
    };

    if (/^(closing\s*balance|total|grand\s*total)$/i.test(desc)) {
      out.status = "skipped";
      out.warnings.push("Summary row — not a transaction");
      out.record = { description: desc };
      result.rows.push(out);
      return;
    }

    const date = parseDate(rawDate, result.dateFormat);
    if (!date) out.errors.push(isBlank(rawDate) ? "Missing date" : `Invalid date "${rawDate}"`);

    let bank = normBank(rawBank);
    if (bank === null) {
      // Bank column empty — default to Apex (same default the app uses
      // elsewhere) so the row is still imported. Flagged in the preview.
      bank = "Apex";
      out.warnings.push("Bank missing — set to Apex");
    } else if (bank === undefined) {
      out.errors.push(`Unknown bank "${rawBank}" (use Apex, HDFC, BDCC or Cash)`);
    }

    if (!credit.ok) out.errors.push(`Invalid credit amount "${rawCredit}"`);
    if (!debit.ok) out.errors.push(`Invalid debit amount "${rawDebit}"`);
    if (credit.value < 0 || debit.value < 0) out.errors.push("Amounts cannot be negative");
    if (credit.value > 0 && debit.value > 0) out.errors.push("Row has both credit and debit — split into two rows");

    let mode = normMode(rawMode);
    if (mode === undefined) {
      out.errors.push(`Unknown mode of payment "${rawMode}"`);
    } else if (mode === null) {
      mode = txn.value ? "Online" : "Cash";
      out.warnings.push(`Mode of payment missing — set to ${mode}`);
    }

    const head = normHead(rawHead);
    if (!head.value) out.warnings.push("Head of account missing");
    else if (!head.known) out.warnings.push(`Head "${head.value}" is not in the Head of Account list (kept as is)`);

    if (txn.sci) out.warnings.push(`Transaction ID "${txn.value}" looks like Excel scientific notation — original digits may be lost`);

    out.record = {
      date,
      description: desc,
      modeOfPayment: mode || "",
      headOfAccount: head.value,
      bank: bank || (isBlank(rawBank) ? "" : String(rawBank)),
      credit: credit.value,
      debit: debit.value,
      transactionId: txn.value,
    };

    // Rows with no amount are still imported (as ₹0 — no effect on any
    // balance) so every line of the day book is kept.
    if (credit.ok && debit.ok && !credit.value && !debit.value) {
      out.warnings.push("No amount — imported as ₹0 (balance not affected)");
    }
    if (out.errors.length) out.status = "error";

    result.rows.push(out);
  });

  return result;
};

// Key used for duplicate detection (file rows vs. records already saved).
const dedupeKey = (r) =>
  [
    typeof r.date === "string" ? r.date.slice(0, 10) : new Date(r.date).toISOString().slice(0, 10),
    r.bank,
    Number(r.credit) || 0,
    Number(r.debit) || 0,
    String(r.transactionId || "").trim().toLowerCase(),
    String(r.description || "").trim().replace(/\s+/g, " ").toLowerCase(),
  ].join("|");

module.exports = {
  parseStatementGrid,
  dedupeKey,
  VALID_BANKS,
  VALID_MODES,
  HEAD_OF_ACCOUNTS,
  FIELD_LABELS,
  TEMPLATE_ORDER,
};