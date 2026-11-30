import { useState, useEffect, useMemo, useRef } from "react";
import { ensureBroadcastCreateAttempt, type BroadcastCreateAttempt } from "../lib/broadcast-idempotency";
import { Card } from "./ui/card";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import { Label } from "./ui/label";
import {
  Send,
  Upload,
  Calendar,
  FileText,
  AlertCircle,
  CheckCircle,
  Image,
  Video,
  MapPin,
  MessageSquare,
  X,
  Plus,
  Trash2,
  ShieldCheck,
  CheckCircle2,
  XCircle,
  AlertTriangle,
  Search,
  Download,
  RefreshCw,
  Loader2,
} from "lucide-react";
import { api, TemplateItem, type BroadcastPreflightResult } from "../lib/api";
import {
  formatLocalScheduledAt,
  getLocalCalendarDate,
  getLocalTimezoneLabel,
} from "../lib/scheduled-at";
import { BroadcastProgressModal } from "./BroadcastProgressModal";
import { AppModal } from "./AppModal";
import { toast } from "sonner";
import {
  buildRecipientMessageIdentity,
  describeRepeatedPayload,
  normalizeBroadcastPhone,
  selectRecipientRows,
  summarizeRepeatedRecipients,
} from "../lib/broadcast-recipient-validation";

interface Contact {
  name: string;
  phone: string;
  variables?: string[];
  mediaUrl?: string;
  fileName?: string;
  headerTextVariables?: string[];
  buttonValues?: Array<{ index: number; type: "URL" | "COPY_CODE"; value: string }>;
  location?: { latitude: number; longitude: number; name: string; address: string };
  rowNumber?: number;
}

export interface DetailedNumberValidation {
  rowNumber: number;
  name: string;
  phone: string;
  normalizedPhone: string;
  status: "valid" | "format_invalid" | "wa_not_found" | "repeated" | "data_missing";
  statusText: string;
  formatValid: boolean;
  formatReason?: string;
  waExists: boolean | null;
  waStatus: string;
  isRepeatedNumber: boolean;
  repeatedRows: number[];
  identicalPayloadRows: number[];
  differentPayloadRows: number[];
  payloadSummary?: string;
  missingDataReason?: string;
}

interface UploadIssue {
  rowNumber: number;
  reason: string;
}

interface BroadcastViewProps {
  onViewHistory: () => void;
  onBroadcastSent?: () => void;
  user?: any;
}

type HeaderType = "none" | "text" | "image" | "video" | "document" | "location";
type UploadMethod = "csv" | "sheet" | "manual" | "contacts";
type ResourceLoadState = "loading" | "loaded" | "error";

const MAX_BROADCAST_RECIPIENTS = 5000;
const MAX_META_CONTACT_VALIDATION_RECIPIENTS = 500;
const recipientCountFormatter = new Intl.NumberFormat("id-ID");

function formatRecipientCount(value: number): string {
  return recipientCountFormatter.format(value);
}

function groupPreflightWarnings(warnings: BroadcastPreflightResult["warnings"]) {
  const groups = new Map<string, { message: string; rowNumbers: number[]; count: number }>();
  for (const warning of warnings) {
    const key = `${warning.code}\0${warning.message}`;
    const group = groups.get(key) ?? { message: warning.message, rowNumbers: [], count: 0 };
    group.count += 1;
    if (warning.rowNumber != null && group.rowNumbers.length < 3) group.rowNumbers.push(warning.rowNumber);
    groups.set(key, group);
  }
  return [...groups.values()];
}

function recipientLimitExceededMessage(currentCount: number): string {
  const excess = Math.max(0, currentCount - MAX_BROADCAST_RECIPIENTS);
  return `Maksimal ${formatRecipientCount(MAX_BROADCAST_RECIPIENTS)} penerima dalam satu broadcast. Saat ini terdapat ${formatRecipientCount(currentCount)} penerima. Kurangi ${formatRecipientCount(excess)} penerima untuk melanjutkan.`;
}

interface LocalTemplate extends TemplateItem {
  headerType?: HeaderType;
  headerText?: string;
  footerText?: string;
  buttons?: Array<{ type: string; text: string; url?: string; phone?: string }>;
  previewExamples?: Record<number, string>;
}

interface ManualRecipient {
  phone: string;
  variables: string[];
  mediaUrl: string;
  fileName: string;
  contactName: string;
  headerValue: string;
  buttonValues: string[];
  latitude: string;
  longitude: string;
  locationName: string;
  locationAddress: string;
}

function parseCsvLine(line: string): string[] {
  const out: string[] = [];
  let current = "";
  let inQuotes = false;

  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    const next = line[i + 1];

    if (ch === '"') {
      if (inQuotes && next === '"') {
        current += '"';
        i += 1;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === "," && !inQuotes) {
      out.push(current.trim());
      current = "";
    } else {
      current += ch;
    }
  }

  out.push(current.trim());
  return out.map((v) => v.replace(/^"(.*)"$/, "$1").trim());
}

function normalizePhoneForImport(value: string): string {
  return normalizeBroadcastPhone(value);
}

function extractBodyTextFromComponents(components: any): string {
  if (!Array.isArray(components)) return "";
  const body = components.find((c: any) => String(c?.type || "").toUpperCase() === "BODY");
  return typeof body?.text === "string" ? body.text : "";
}

function extractHeaderInfo(components: any): { type: HeaderType; text?: string } {
  if (!Array.isArray(components)) return { type: "none" };
  const header = components.find((c: any) => String(c?.type || "").toUpperCase() === "HEADER");
  if (!header) return { type: "none" };

  const format = String(header?.format || "").toUpperCase();
  if (format === "TEXT") return { type: "text", text: header?.text || "" };
  if (format === "IMAGE") return { type: "image" };
  if (format === "VIDEO") return { type: "video" };
  if (format === "DOCUMENT") return { type: "document" };
  if (format === "LOCATION") return { type: "location" };

  return { type: "none" };
}

function extractFooterText(components: any): string {
  if (!Array.isArray(components)) return "";
  const footer = components.find((c: any) => String(c?.type || "").toUpperCase() === "FOOTER");
  return typeof footer?.text === "string" ? footer.text : "";
}

function extractButtons(components: any): Array<{ type: string; text: string; url?: string; phone?: string }> {
  if (!Array.isArray(components)) return [];
  const btnComp = components.find((c: any) => String(c?.type || "").toUpperCase() === "BUTTONS");
  if (!btnComp || !Array.isArray(btnComp.buttons)) return [];

  return btnComp.buttons.map((b: any) => ({
    type: String(b?.type || "").toUpperCase(),
    text: String(b?.text || ""),
    ...(b?.url ? { url: String(b.url) } : {}),
    ...(b?.phone_number ? { phone: String(b.phone_number) } : {}),
  }));
}

function extractPreviewExamples(components: any): Record<number, string> {
  if (!Array.isArray(components)) return {};
  const body = components.find((c: any) => String(c?.type || "").toUpperCase() === "BODY");
  const metaBodyText = body?.example?.body_text?.[0];
  if (Array.isArray(metaBodyText)) {
    return metaBodyText.reduce<Record<number, string>>((acc, value, index) => {
      if (typeof value === "string") acc[index + 1] = value;
      return acc;
    }, {});
  }
  const raw = body?.example_values || body?.examples || body?.preview_examples;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};

  return Object.entries(raw).reduce<Record<number, string>>((acc, [key, value]) => {
    const idx = Number(key);
    if (Number.isFinite(idx) && typeof value === "string") acc[idx] = value;
    return acc;
  }, {});
}

function extractVariables(content: string): number[] {
  const regex = /\{\{(\d+)\}\}/g;
  const matches = [...(content || "").matchAll(regex)];
  const nums = matches.map((m) => Number(m[1])).filter((n) => Number.isFinite(n));
  return [...new Set(nums)].sort((a, b) => a - b);
}

function guessVariableExample(text: string, idx: number) {
  const normalized = (text || "").toLowerCase();
  const token = `{{${idx}}}`;
  const tokenIndex = normalized.indexOf(token.toLowerCase());
  const area =
    tokenIndex >= 0
      ? normalized.slice(Math.max(0, tokenIndex - 60), Math.min(normalized.length, tokenIndex + 60))
      : normalized;

  if (/(ayah|bunda|orang tua|wali|yth|kepada|nama|siswa|peserta)/i.test(area)) return "Bapak/Ibu Fulan";
  if (/(link|tautan|lampiran|dokumen|file|pdf|unduh|download)/i.test(area)) return "https://app.mckuadrat.com/file/contoh";
  if (/(kelas|rombel)/i.test(area)) return "X-A";
  if (/(tanggal|tgl|hari|jadwal)/i.test(area)) return "7 Maret 2026";
  if (/(sekolah|yayasan|instansi)/i.test(area)) return "Sekolah Pesat Bogor";
  if (/(nomor|telepon|kontak|wa|whatsapp)/i.test(area)) return "087870001999";
  if (/(uang|biaya|tagihan|pembayaran|nominal|rp)/i.test(area)) return "Rp450.000";
  return `Contoh ${idx}`;
}

function buildInitialExamples(text: string): Record<number, string> {
  return extractVariables(text).reduce<Record<number, string>>((acc, idx) => {
    acc[idx] = guessVariableExample(text, idx);
    return acc;
  }, {});
}

function applyExamplesToText(text: string, examples: Record<number, string>) {
  let next = text || "";
  extractVariables(next).forEach((idx) => {
    const replacement = examples[idx]?.trim() || guessVariableExample(text, idx);
    next = next.split(`{{${idx}}}`).join(replacement);
  });
  return next;
}

function parseContactsFromStructuredCsv(text: string, selectedTemplate: LocalTemplate | null) {
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/).filter((line) => line.trim());

  if (lines.length < 2) {
    return {
      contacts: [] as Contact[],
      issues: [{ rowNumber: 1, reason: "File CSV kosong atau hanya berisi header" }],
      duplicateCount: 0,
    };
  }

  const header = parseCsvLine(lines[0]).map((x) => x.trim().toLowerCase());
  const idx = (name: string) => header.indexOf(name.toLowerCase());

  const numberIndex = idx("nomor");
  const contactNameIndex = idx("contactname");
  const mediaIndex = idx("follow_media");
  const fileNameIndex = idx("filename");
  const headerValueIndex = idx("header_var1");
  const latitudeIndex = idx("latitude"); const longitudeIndex = idx("longitude");
  const locationNameIndex = idx("location_name"); const locationAddressIndex = idx("location_address");
  const varIndexes = header
    .map((col, i) => ({ col, i }))
    .filter((x) => /^var[\s_]*\d+$/.test(x.col))
    .sort((a, b) => {
      const numA = Number(a.col.replace(/[\s_]/g, "").slice(3));
      const numB = Number(b.col.replace(/[\s_]/g, "").slice(3));
      return numA - numB;
    });

  if (numberIndex < 0) {
    return {
      contacts: [] as Contact[],
      issues: [{ rowNumber: 1, reason: "Kolom Nomor wajib ada" }],
      duplicateCount: 0,
    };
  }

  const requiresMedia = ["image", "video", "document"].includes(selectedTemplate?.headerType || "none");
  const contacts: Contact[] = [];
  const issues: UploadIssue[] = [];
  const seenPhones = new Set<string>();
  let duplicateCount = 0;

  lines.slice(1).forEach((line, rowIdx) => {
    const rowNumber = rowIdx + 2;
    const cols = parseCsvLine(line);
    const phone = normalizePhoneForImport(cols[numberIndex] || "");
    const variables = varIndexes.map((v) => cols[v.i] || "");
    const mediaUrl = mediaIndex >= 0 ? (cols[mediaIndex] || "").trim() : "";
    const fileName = fileNameIndex >= 0 ? (cols[fileNameIndex] || "").trim() : "";
    const headerValue = headerValueIndex >= 0 ? (cols[headerValueIndex] || "").trim() : "";
    const requirements = selectedTemplate?.runtimeRequirements;
    const buttonValues = (requirements?.buttonRequirements || []).map((requirement, index) => ({ ...requirement, value: (cols[idx(`button_param${index + 1}`)] || "").trim() }));
    const contactName =
      (contactNameIndex >= 0 ? cols[contactNameIndex] : "")?.trim() ||
      phone ||
      `Baris ${rowNumber}`;

    if (!phone) {
      issues.push({ rowNumber, reason: "Nomor kosong" });
    }

    if (phone && !/^62\d{8,15}$/.test(phone)) {
      issues.push({ rowNumber, reason: "Format nomor tidak valid" });
    }

    if (requiresMedia && !mediaUrl) {
      issues.push({
        rowNumber,
        reason: "follow_media wajib diisi karena template memakai header media",
      });
    }
    if (requirements?.headerTextVariableCount && !headerValue) issues.push({ rowNumber, reason: "header_var1 wajib diisi" });
    if (buttonValues.some((item) => !item.value)) issues.push({ rowNumber, reason: "button_param wajib diisi" });
    if (requirements?.requiresLocation) {
      const lat = Number(cols[latitudeIndex] || ""); const lng = Number(cols[longitudeIndex] || "");
      if (!Number.isFinite(lat) || lat < -90 || lat > 90 || !Number.isFinite(lng) || lng < -180 || lng > 180 || !String(cols[locationNameIndex] || "").trim() || !String(cols[locationAddressIndex] || "").trim()) issues.push({ rowNumber, reason: "Kolom lokasi belum lengkap" });
    }

    if (phone) {
      if (seenPhones.has(phone)) {
        duplicateCount += 1;
      } else {
        seenPhones.add(phone);
      }
    }

    contacts.push({
      name: contactName,
      phone,
      variables,
      mediaUrl,
      fileName,
      headerTextVariables: requirements?.headerTextVariableCount ? [headerValue] : [],
      buttonValues,
      location: requirements?.requiresLocation ? {
        latitude: Number(cols[latitudeIndex] || ""), longitude: Number(cols[longitudeIndex] || ""),
        name: String(cols[locationNameIndex] || "").trim(), address: String(cols[locationAddressIndex] || "").trim(),
      } : undefined,
      rowNumber,
    });
  });

  return { contacts, issues, duplicateCount };
}

function getTemplateDateValue(template: any) {
  const raw = template?.createdAt || template?.created_at;

  if (raw) {
    const date = new Date(raw).getTime();
    if (!Number.isNaN(date)) return date;
  }

  return 0;
}

function compareTemplates(a: any, b: any) {
  const timeDiff = getTemplateDateValue(b) - getTemplateDateValue(a);
  if (timeDiff !== 0) return timeDiff;
  return String(b.id || "").localeCompare(String(a.id || ""));
}

function HeaderPreviewBox({ type, text }: { type: HeaderType; text?: string }) {
  if (type === "none") return null;

  if (type === "text") {
    return <div className="mb-2 text-[13px] font-semibold text-slate-900">{text || "Header text"}</div>;
  }

  if (type === "image") {
    return (
      <div className="mb-2 overflow-hidden rounded-t-xl rounded-b-md bg-slate-200">
        <div className="h-36 flex items-center justify-center bg-gradient-to-b from-slate-200 to-slate-300">
          <Image className="w-10 h-10 text-slate-500" />
        </div>
      </div>
    );
  }

  if (type === "video") {
    return (
      <div className="mb-2 overflow-hidden rounded-t-xl rounded-b-md bg-slate-200">
        <div className="h-36 flex items-center justify-center bg-gradient-to-b from-slate-200 to-slate-300">
          <Video className="w-10 h-10 text-slate-500" />
        </div>
      </div>
    );
  }

  if (type === "document") {
    return (
      <div className="mb-2 rounded-xl bg-[#f4efdf] p-4">
        <div className="flex flex-col items-center justify-center py-3 text-center">
          <FileText className="w-10 h-10 text-slate-700 mb-3" />
          <div className="w-full text-left">
            <div className="text-[13px] font-medium text-slate-800">Dokumen</div>
          </div>
        </div>
      </div>
    );
  }

  if (type === "location") {
    return (
      <div className="mb-2 rounded-xl bg-[#eef3f7] p-4">
        <div className="flex items-center gap-3">
          <div className="w-10 h-10 rounded-full bg-white flex items-center justify-center shadow-sm">
            <MapPin className="w-5 h-5 text-slate-700" />
          </div>
          <div>
            <div className="text-[13px] font-medium text-slate-800">Lokasi</div>
          </div>
        </div>
      </div>
    );
  }

  return null;
}

function renderFormattedText(text: string): React.ReactNode {
  if (!text) return "";

  // Split by formatting tokens: ```code```, *bold*, _italic_, ~strike~
  const regex = /(\`\`\`[\s\S]+?\`\`\`|\*[^*]+?\*|_[^_]+?_|~[^~]+?~)/g;
  const parts = text.split(regex);

  return parts.map((part, index) => {
    if (part.startsWith("```") && part.endsWith("```")) {
      return (
        <code key={index} className="font-mono bg-slate-100 px-1.5 py-0.5 rounded text-xs text-rose-600 break-all">
          {part.slice(3, -3)}
        </code>
      );
    }
    if (part.startsWith("*") && part.endsWith("*")) {
      return (
        <strong key={index} className="font-bold">
          {renderFormattedText(part.slice(1, -1))}
        </strong>
      );
    }
    if (part.startsWith("_") && part.endsWith("_")) {
      return (
        <em key={index} className="italic">
          {renderFormattedText(part.slice(1, -1))}
        </em>
      );
    }
    if (part.startsWith("~") && part.endsWith("~")) {
      return (
        <span key={index} className="line-through text-slate-500">
          {renderFormattedText(part.slice(1, -1))}
        </span>
      );
    }
    return part;
  });
}

function WhatsAppBubblePreview({
  headerType,
  headerText,
  body,
  footer,
  buttons,
}: {
  headerType: HeaderType;
  headerText?: string;
  body: string;
  footer?: string;
  buttons?: Array<{ type: string; text: string }>;
}) {
  const activeButtons = buttons?.filter((btn) => btn.text?.trim()) || [];

  return (
    <div className="rounded-[28px] bg-[#e7ddd4] p-4 md:p-5">
      <div className="max-w-[360px] ml-auto">
        <div className="rounded-[18px] rounded-tr-md bg-white shadow-sm overflow-hidden border border-black/5">
          <div className="px-3 pt-3 pb-2">
            <HeaderPreviewBox type={headerType} text={headerText} />

            <div className="text-[13.5px] leading-6 text-slate-800 whitespace-pre-wrap break-words">
              {body ? renderFormattedText(body) : "Pilih template untuk melihat preview"}
            </div>

            {footer?.trim() && (
              <div className="mt-2 text-[11px] text-slate-500 leading-4">{footer}</div>
            )}
          </div>

          {activeButtons.length > 0 && (
            <div className="border-t bg-white">
              {activeButtons.map((btn, idx) => (
                <button
                  key={`${btn.text}-${idx}`}
                  type="button"
                  className={`w-full flex items-center justify-center gap-2 px-3 py-3 text-[13px] font-medium text-[#1677f2] ${idx !== 0 ? "border-t" : ""
                    }`}
                >
                  <MessageSquare className="w-4 h-4" />
                  <span>{btn.text}</span>
                </button>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

function evaluateContactsValidation(
  contactsList: Contact[],
  selectedTemplate: LocalTemplate | null,
  metaResultsMap: Record<string, { waExists: boolean | null; waStatus: string }> = {},
): DetailedNumberValidation[] {
  const phoneRowMap = new Map<string, number[]>();
  const identityByRow = new Map<number, string>();
  const requiresMedia = ["image", "video", "document"].includes(selectedTemplate?.headerType || "none");

  // First pass: group normalized destinations without assuming that repeated
  // numbers represent the same student or the same message.
  contactsList.forEach((c, index) => {
    const rowNumber = c.rowNumber ?? index + 1;
    const rawPhone = String(c.phone || "").trim();
    const digitsOnly = rawPhone.replace(/\D/g, "");
    const normalizedPhone = normalizePhoneForImport(rawPhone);
    const normKey = digitsOnly.startsWith("62") ? digitsOnly : normalizedPhone;

    if (normKey) {
      if (!phoneRowMap.has(normKey)) {
        phoneRowMap.set(normKey, []);
      }
      phoneRowMap.get(normKey)!.push(rowNumber);
    }
    identityByRow.set(rowNumber, buildRecipientMessageIdentity(
      selectedTemplate?.id,
      c,
      selectedTemplate?.runtimeRequirements?.bodyVariableCount,
    ));
  });

  // Second pass: evaluate each contact
  return contactsList.map((c, index) => {
    const rowNumber = c.rowNumber ?? index + 1;
    const rawPhone = String(c.phone || "").trim();
    const digitsOnly = rawPhone.replace(/\D/g, "");
    const normalizedPhone = normalizePhoneForImport(rawPhone);

    let formatValid = true;
    let formatReason: string | undefined = undefined;

    if (!rawPhone) {
      formatValid = false;
      formatReason = "Nomor telepon kosong";
    } else if (digitsOnly.length < 9 || digitsOnly.length > 15) {
      formatValid = false;
      formatReason = `Panjang nomor (${digitsOnly.length} digit) tidak standar (minimal 9, maksimal 15 digit)`;
    } else if (!/^62\d{8,13}$/.test(normalizedPhone) && !/^\d{9,15}$/.test(normalizedPhone)) {
      formatValid = false;
      formatReason = "Format nomor tidak sesuai standar (harus 628... / +628...)";
    } else if (/^628000|^62000|^00000/.test(digitsOnly)) {
      formatValid = false;
      formatReason = "Terdeteksi sebagai nomor fiktif / dummy";
    }

    const normKey = digitsOnly.startsWith("62") ? digitsOnly : normalizedPhone;
    const repeatedRows = normKey ? (phoneRowMap.get(normKey) || []).filter((r) => r !== rowNumber) : [];
    const isRepeatedNumber = repeatedRows.length > 0;
    const identity = identityByRow.get(rowNumber) ?? "";
    const otherPayloads = repeatedRows.map((otherRowNumber) => ({
      rowNumber: otherRowNumber,
      identity: identityByRow.get(otherRowNumber) ?? "",
    }));
    const payloadComparison = describeRepeatedPayload(identity, otherPayloads);

    let missingDataReason: string | undefined = undefined;
    if (requiresMedia && !String(c.mediaUrl || "").trim()) {
      missingDataReason = "follow_media wajib diisi karena template menggunakan media header";
    }

    const metaInfo = metaResultsMap[normalizedPhone] || metaResultsMap[`+${normalizedPhone}`] || metaResultsMap[digitsOnly];
    const waExists = metaInfo ? metaInfo.waExists : null;
    const waStatus = metaInfo ? metaInfo.waStatus : "unknown";

    let status: "valid" | "format_invalid" | "wa_not_found" | "repeated" | "data_missing" = "valid";
    let statusText = "Valid & Siap Dikirim";

    if (!formatValid) {
      status = "format_invalid";
      statusText = formatReason || "Format Tidak Valid";
    } else if (missingDataReason) {
      status = "data_missing";
      statusText = missingDataReason;
    } else if (waExists === false) {
      status = "wa_not_found";
      statusText = "Nomor tidak terdaftar di WhatsApp";
    } else if (isRepeatedNumber) {
      status = "repeated";
      statusText = payloadComparison.summary || `Nomor sama dengan baris #${repeatedRows.join(", #")}`;
    } else if (waExists === true) {
      status = "valid";
      statusText = "Terverifikasi di WhatsApp (Aktif)";
    }

    return {
      rowNumber,
      name: c.name || rawPhone,
      phone: rawPhone,
      normalizedPhone,
      status,
      statusText,
      formatValid,
      formatReason,
      waExists,
      waStatus,
      isRepeatedNumber,
      repeatedRows,
      identicalPayloadRows: payloadComparison.identicalRows,
      differentPayloadRows: payloadComparison.differentRows,
      payloadSummary: payloadComparison.summary,
      missingDataReason,
    };
  });
}

export function BroadcastView({ onViewHistory, onBroadcastSent, user }: BroadcastViewProps) {
  const labelsKey = user?.org_id ? `sipesa_contact_labels_${user.org_id}` : "sipesa_contact_labels";
  const [selectedNumber, setSelectedNumber] = useState("");
  const [whatsappNumbers, setWhatsappNumbers] = useState<any[]>([]);
  const [templates, setTemplates] = useState<LocalTemplate[]>([]);
  const [selectedTemplateId, setSelectedTemplateId] = useState("");
  const availableTemplates = useMemo(() => {
    const sender = whatsappNumbers.find((number) => number.id === selectedNumber);
    return templates.filter((template) => Boolean(sender?.wabaId && template.wabaId && sender.wabaId === template.wabaId));
  }, [templates, whatsappNumbers, selectedNumber]);
  const selectedTemplate = useMemo(
    () => availableTemplates.find((t) => t.id === selectedTemplateId) || null,
    [availableTemplates, selectedTemplateId],
  );
  useEffect(() => {
    if (selectedTemplateId && !availableTemplates.some((template) => template.id === selectedTemplateId)) {
      setSelectedTemplateId(availableTemplates[0]?.id || "");
    }
  }, [availableTemplates, selectedTemplateId]);
  const [csvFile, setCsvFile] = useState<File | null>(null);
  const [contacts, setContacts] = useState<Contact[]>([]);
  const [uploadMethod, setUploadMethod] = useState<UploadMethod>("csv");
  const [sheetUrl, setSheetUrl] = useState("");
  const [sheetName, setSheetName] = useState("");
  const [scheduleEnabled, setScheduleEnabled] = useState(false);
  const [scheduleDate, setScheduleDate] = useState("");
  const [scheduleTime, setScheduleTime] = useState("");
  const [loading, setLoading] = useState(false);
  const [senderLoadState, setSenderLoadState] = useState<ResourceLoadState>("loading");
  const [templateLoadState, setTemplateLoadState] = useState<ResourceLoadState>("loading");
  const [sending, setSending] = useState(false);
  const [uploadStatus, setUploadStatus] = useState<"idle" | "success" | "error">("idle");
  const [uploadIssues, setUploadIssues] = useState<UploadIssue[]>([]);
  const [duplicateCount, setDuplicateCount] = useState(0);
  const [allowDuplicateRecipients, setAllowDuplicateRecipients] = useState(false);
  const [manualRecipients, setManualRecipients] = useState<ManualRecipient[]>([]);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  // Validation States
  const [validationDetails, setValidationDetails] = useState<DetailedNumberValidation[]>([]);
  const [isValidatingNumbers, setIsValidatingNumbers] = useState(false);
  const [validationModalOpen, setValidationModalOpen] = useState(false);
  const [validationDetailsModalOpen, setValidationDetailsModalOpen] = useState(false);
  const [validationFilterTab, setValidationFilterTab] = useState<
    "all" | "valid" | "format_invalid" | "wa_not_found" | "repeated" | "data_missing"
  >("all");
  const [validationSearchQuery, setValidationSearchQuery] = useState("");
  const [selectedValidationRows, setSelectedValidationRows] = useState<number[]>([]);
  const [pendingImport, setPendingImport] = useState<{
    contacts: Contact[];
    issues: UploadIssue[];
    duplicateCount: number;
    csvFile: File | null;
  } | null>(null);
  const [metaChecked, setMetaChecked] = useState(false);
  const [metaErrorMsg, setMetaErrorMsg] = useState<string | null>(null);
  const [duplicateApproval, setDuplicateApproval] = useState<{
    contacts: Contact[];
    message: string;
    duplicateCount: number;
    identicalCount: number;
    differentCount: number;
  } | null>(null);
  const importValidationRequestRef = useRef(0);

  const [allOrgContacts, setAllOrgContacts] = useState<any[]>([]);
  const [orgContactPage, setOrgContactPage] = useState(1);
  const [orgContactTotalPages, setOrgContactTotalPages] = useState(1);
  const [orgContactTotal, setOrgContactTotal] = useState(0);
  const [debouncedContactSearch, setDebouncedContactSearch] = useState("");
  const [selectedOrgContacts, setSelectedOrgContacts] = useState<Record<string, any>>({});
  const [selectedContactIds, setSelectedContactIds] = useState<string[]>([]);
  const [selectedLabels, setSelectedLabels] = useState<string[]>([]);
  const [contactLabels, setContactLabels] = useState<Record<string, string>>({});
  const [contactSearchQuery, setContactSearchQuery] = useState("");

  const [currentTokens, setCurrentTokens] = useState(0);
  const [tokenPrice, setTokenPrice] = useState(0);
  const requiredTokens = contacts.length;
  const hasEnoughTokens = currentTokens >= requiredTokens;
  const isRecipientLimitExceeded = contacts.length > MAX_BROADCAST_RECIPIENTS;
  const localScheduleMinDate = getLocalCalendarDate();
  const localTimezoneLabel = getLocalTimezoneLabel();

  const [confirmOpen, setConfirmOpen] = useState(false);
  const [checkingDuplicateRisk, setCheckingDuplicateRisk] = useState(false);
  const [duplicateRiskAcknowledged, setDuplicateRiskAcknowledged] = useState(false);
  const [preflightResult, setPreflightResult] = useState<BroadcastPreflightResult | null>(null);
  const groupedPreflightWarnings = useMemo(
    () => groupPreflightWarnings(preflightResult?.warnings ?? []),
    [preflightResult],
  );
  const sendInFlightRef = useRef(false);
  const createAttemptRef = useRef<BroadcastCreateAttempt | null>(null);
  const [progressModalOpen, setProgressModalOpen] = useState(false);
  const [activeBroadcastId, setActiveBroadcastId] = useState<string | null>(null);
  const [resultModal, setResultModal] = useState<{
    open: boolean;
    type: "success" | "error" | "info";
    title: string;
    message: string;
    broadcastId?: string | null;
  }>({
    open: false,
    type: "info",
    title: "",
    message: "",
    broadcastId: null,
  });

  useEffect(() => {
    if (pendingImport) return;

    if (contacts.length > 0) {
      setValidationDetails((prev) => {
        const existingMetaMap: Record<string, { waExists: boolean | null; waStatus: string }> = {};
        prev.forEach((item) => {
          if (item.waExists !== null) {
            existingMetaMap[item.normalizedPhone] = { waExists: item.waExists, waStatus: item.waStatus };
          }
        });
        return evaluateContactsValidation(contacts, selectedTemplate, existingMetaMap);
      });
    } else {
      setValidationDetails([]);
      setMetaChecked(false);
      setMetaErrorMsg(null);
    }
  }, [contacts, selectedTemplate, pendingImport]);

  const validationSummary = useMemo(() => {
    const total = validationDetails.length;
    const validCount = validationDetails.filter((v) => v.status === "valid" || v.status === "repeated").length;
    const formatInvalidCount = validationDetails.filter((v) => v.status === "format_invalid").length;
    const waNotFoundCount = validationDetails.filter((v) => v.status === "wa_not_found").length;
    const repeatedCount = validationDetails.filter((v) => v.isRepeatedNumber).length;
    const identicalPayloadCount = validationDetails.filter((v) => v.identicalPayloadRows.length > 0).length;
    const dataMissingCount = validationDetails.filter((v) => v.status === "data_missing").length;
    const uniqueNumberCount = new Set(
      validationDetails.map((v) => v.normalizedPhone).filter(Boolean),
    ).size;

    return {
      total,
      validCount,
      formatInvalidCount,
      waNotFoundCount,
      repeatedCount,
      identicalPayloadCount,
      uniqueNumberCount,
      dataMissingCount,
      hasErrors: formatInvalidCount + waNotFoundCount + dataMissingCount > 0,
    };
  }, [validationDetails]);
  const pendingImportOverLimit = (pendingImport?.contacts.length ?? 0) > MAX_BROADCAST_RECIPIENTS;

  const filteredValidationList = useMemo(() => {
    return validationDetails.filter((item) => {
      if (validationFilterTab === "valid" && !["valid", "repeated"].includes(item.status)) return false;
      if (validationFilterTab === "repeated" && !item.isRepeatedNumber) return false;
      if (!["all", "valid", "repeated"].includes(validationFilterTab) && item.status !== validationFilterTab) return false;
      if (validationSearchQuery.trim()) {
        const q = validationSearchQuery.toLowerCase();
        return (
          item.name.toLowerCase().includes(q) ||
          item.phone.toLowerCase().includes(q) ||
          item.statusText.toLowerCase().includes(q)
        );
      }
      return true;
    });
  }, [validationDetails, validationFilterTab, validationSearchQuery]);

  const groupedFilteredValidationList = useMemo(() => {
    const groups = new Map<string, DetailedNumberValidation[]>();
    filteredValidationList.forEach((item) => {
      const key = item.isRepeatedNumber && item.normalizedPhone
        ? `phone:${item.normalizedPhone}`
        : `row:${item.rowNumber}`;
      const group = groups.get(key) ?? [];
      group.push(item);
      groups.set(key, group);
    });
    return [...groups.values()].flatMap((group) =>
      [...group].sort((left, right) => left.rowNumber - right.rowNumber),
    );
  }, [filteredValidationList]);

  const allFilteredValidationRowsSelected =
    filteredValidationList.length > 0 &&
    filteredValidationList.every((item) => selectedValidationRows.includes(item.rowNumber));

  const toggleAllFilteredValidationRows = () => {
    const filteredRows = filteredValidationList.map((item) => item.rowNumber);
    setSelectedValidationRows((current) => {
      if (filteredRows.every((rowNumber) => current.includes(rowNumber))) {
        return current.filter((rowNumber) => !filteredRows.includes(rowNumber));
      }
      return [...new Set([...current, ...filteredRows])];
    });
  };

  const handleValidateWithMeta = async (contactsOverride?: Contact[]) => {
    const contactsToValidate = contactsOverride ?? pendingImport?.contacts ?? contacts;

    if (contactsToValidate.length === 0) {
      toast.error("Belum ada kontak yang diimpor.");
      return;
    }

    if (!selectedNumber) {
      toast.error("Pilih nomor pengirim terlebih dahulu untuk memeriksa WhatsApp.");
      return;
    }

    // Meta contact verification is an optional enhancement. Keep it bounded so
    // importing a large campaign never waits for up to 100 sequential network
    // chunks before the locally validated recipients can be selected.
    if (contactsToValidate.length > MAX_META_CONTACT_VALIDATION_RECIPIENTS) {
      setMetaChecked(false);
      setMetaErrorMsg(
        `Pemeriksaan WhatsApp massal dibatasi ${formatRecipientCount(MAX_META_CONTACT_VALIDATION_RECIPIENTS)} nomor. Validasi format, data wajib, dan nomor berulang tetap dilakukan untuk seluruh penerima.`,
      );
      setValidationDetails(evaluateContactsValidation(contactsToValidate, selectedTemplate));
      return;
    }

    const requestId = ++importValidationRequestRef.current;
    setIsValidatingNumbers(true);
    try {
      const phones = contactsToValidate.map((c) => c.phone);
      const res = await api.validateNumbers(selectedNumber, phones);

      if (requestId !== importValidationRequestRef.current) return;

      if (!res.success) {
        setMetaChecked(false);
        setMetaErrorMsg("error" in res ? res.error : "Pemeriksaan WhatsApp tidak tersedia.");
        toast.error("Gagal melakukan validasi nomor: " + ("error" in res ? res.error : "Unknown error"));
      } else {
        const metaResultsMap: Record<string, { waExists: boolean | null; waStatus: string }> = {};
        (res.data?.results || []).forEach((item) => {
          metaResultsMap[item.normalized] = {
            waExists: item.waExists,
            waStatus: item.waStatus,
          };
          if (item.input) {
            metaResultsMap[item.input] = {
              waExists: item.waExists,
              waStatus: item.waStatus,
            };
          }
        });

        setMetaChecked(res.data?.checkedWithMeta ?? false);
        setMetaErrorMsg(res.data?.metaError || null);

        const evaluated = evaluateContactsValidation(contactsToValidate, selectedTemplate, metaResultsMap);
        setValidationDetails(evaluated);

        const invalidCount = evaluated.filter((v) => !["valid", "repeated"].includes(v.status)).length;
        if (invalidCount === 0) {
          toast.success(`Semua ${formatRecipientCount(contactsToValidate.length)} nomor berhasil divalidasi & terdaftar di WA!`);
        } else {
          toast.warning(
            `Validasi selesai: ${formatRecipientCount(evaluated.filter((v) => ["valid", "repeated"].includes(v.status)).length)} siap, ${formatRecipientCount(invalidCount)} nomor bermasalah. Klik 'Detail & Filter' untuk melihat.`,
          );
        }
      }
    } catch (err: any) {
      toast.error("Terjadi kesalahan saat memvalidasi nomor: " + err.message);
    } finally {
      if (requestId === importValidationRequestRef.current) {
        setIsValidatingNumbers(false);
      }
    }
  };

  const handleExportValidationCSV = () => {
    if (validationDetails.length === 0) return;

    const headers = ["Row", "Nama", "Nomor", "Status", "Keterangan", "Ringkasan Payload", "WhatsApp Terdaftar"];
    const rows = validationDetails.map((v) => [
      v.rowNumber,
      `"${(v.name || "").replace(/"/g, '""')}"`,
      `"${v.phone}"`,
      `"${v.status}"`,
      `"${(v.statusText || "").replace(/"/g, '""')}"`,
      `"${(v.payloadSummary || "").replace(/"/g, '""')}"`,
      v.waExists === true ? "Ya" : v.waExists === false ? "Tidak" : "Belum Diperiksa",
    ]);

    const csvContent = [headers.join(","), ...rows.map((r) => r.join(","))].join("\n");
    const blob = new Blob([csvContent], { type: "text/csv;charset=utf-8;" });
    const url = window.URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `laporan-validasi-nomor-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    window.URL.revokeObjectURL(url);
    toast.success("Laporan validasi berhasil diunduh.");
  };

  const handleImportedContacts = (
    importedContacts: Contact[],
    issues: UploadIssue[],
    dupCount: number,
    importedCsvFile: File | null = null,
  ) => {
    // A duplicate approval belongs only to the import that requested it.
    setAllowDuplicateRecipients(false);
    setDuplicateApproval(null);
    setPendingImport({
      contacts: importedContacts,
      issues,
      duplicateCount: dupCount,
      csvFile: importedCsvFile,
    });
    const evaluated = evaluateContactsValidation(importedContacts, selectedTemplate);
    setValidationDetails(evaluated);
    setSelectedValidationRows(evaluated.map((item) => item.rowNumber));
    setValidationFilterTab("all");
    setValidationSearchQuery("");
    setMetaChecked(false);
    setMetaErrorMsg(selectedNumber ? null : "Pilih nomor pengirim untuk memeriksa apakah nomor terdaftar di WhatsApp.");
    setValidationDetailsModalOpen(false);
    setValidationModalOpen(true);

    if (selectedNumber) {
      void handleValidateWithMeta(importedContacts);
    }
  };

  const closePendingImport = () => {
    importValidationRequestRef.current += 1;
    setIsValidatingNumbers(false);
    setValidationModalOpen(false);
    setValidationDetailsModalOpen(false);
    setPendingImport(null);
    setValidationDetails([]);
    setSelectedValidationRows([]);
    setValidationFilterTab("all");
    setValidationSearchQuery("");
    setMetaChecked(false);
    setMetaErrorMsg(null);
    setDuplicateApproval(null);
    if (fileInputRef.current) fileInputRef.current.value = "";
  };

  const countDuplicateRows = (selectedContacts: Contact[]) => {
    const seen = new Set<string>();
    let count = 0;
    selectedContacts.forEach((contact) => {
      const key = normalizePhoneForImport(contact.phone);
      if (key && seen.has(key)) count += 1;
      else if (key) seen.add(key);
    });
    return count;
  };

  const commitPendingImport = (selectedContacts: Contact[], message: string, allowDuplicates = false) => {
    if (!pendingImport) return;
    if (selectedContacts.length > MAX_BROADCAST_RECIPIENTS) {
      toast.error(recipientLimitExceededMessage(selectedContacts.length));
      return;
    }

    applyContactsResult({
      contacts: selectedContacts,
      issues: [],
      duplicateCount: allowDuplicates ? countDuplicateRows(selectedContacts) : 0,
    });
    setCsvFile(pendingImport.csvFile);
    setValidationModalOpen(false);
    setValidationDetailsModalOpen(false);
    setPendingImport(null);
    setSelectedValidationRows([]);
    setMetaErrorMsg(null);
    setAllowDuplicateRecipients(allowDuplicates);
    setDuplicateApproval(null);
    toast.success(message);
  };

  const requestImportWithDuplicateApproval = (selectedContacts: Contact[], message: string) => {
    const repeated = summarizeRepeatedRecipients(
      selectedContacts,
      selectedTemplate?.id,
      selectedTemplate?.runtimeRequirements?.bodyVariableCount,
    );
    if (repeated.additionalRows > 0) {
      setDuplicateApproval({
        contacts: selectedContacts,
        message,
        duplicateCount: repeated.additionalRows,
        identicalCount: repeated.identicalAdditionalRows,
        differentCount: repeated.differentAdditionalRows,
      });
      return;
    }
    commitPendingImport(selectedContacts, message, false);
  };

  const handleImportAll = () => {
    if (!pendingImport) return;
    requestImportWithDuplicateApproval(
      pendingImport.contacts,
      `${formatRecipientCount(pendingImport.contacts.length)} nomor berhasil diimpor.`,
    );
  };

  const handleRemoveAllProblematic = () => {
    if (!pendingImport) return;

    const cleanContacts: Contact[] = [];

    pendingImport.contacts.forEach((c, index) => {
      const rowNum = c.rowNumber ?? index + 1;
      const detail = validationDetails.find((v) => v.rowNumber === rowNum);
      if (!detail) {
        cleanContacts.push(c);
        return;
      }

      // Filter out invalid format, missing data, or not on WA
      if (
        !detail.formatValid ||
        detail.status === "format_invalid" ||
        detail.status === "data_missing" ||
        detail.waExists === false
      ) {
        return;
      }

      // Repeated destinations are intentional rows until the user chooses
      // otherwise. Keep every valid row and its original order.
      cleanContacts.push(c);
    });

    const removedCount = pendingImport.contacts.length - cleanContacts.length;
    requestImportWithDuplicateApproval(
      cleanContacts,
      `${formatRecipientCount(removedCount)} data invalid dihapus. ${formatRecipientCount(cleanContacts.length)} baris berhasil diimpor.`,
    );
  };

  const handleImportSelected = () => {
    if (!pendingImport) return;

    const selectedContacts = selectRecipientRows(pendingImport.contacts, selectedValidationRows);

    if (selectedContacts.length === 0) {
      toast.error("Pilih minimal satu nomor untuk diimpor.");
      return;
    }

    requestImportWithDuplicateApproval(selectedContacts, `${formatRecipientCount(selectedContacts.length)} nomor terpilih berhasil diimpor.`);
  };

  const openResultModal = (
    type: "success" | "error" | "info",
    title: string,
    message: string,
    broadcastId?: string | null,
  ) => {
    setResultModal({ open: true, type, title, message, broadcastId });
  };

  const closeResultModal = () => {
    setResultModal({
      open: false,
      type: "info",
      title: "",
      message: "",
      broadcastId: null,
    });
  };

  useEffect(() => {
    loadInitialData();
  }, []);

  const variableCount = useMemo(() => {
    if (!selectedTemplate) return 0;
    const body = selectedTemplate.content || extractBodyTextFromComponents(selectedTemplate.components) || "";
    return extractVariables(body).length;
  }, [selectedTemplate]);

  const uniqueLabels = useMemo(() => {
    const set = new Set<string>();
    Object.values(contactLabels).forEach((lbl) => {
      if (lbl.trim()) set.add(lbl.trim());
    });
    return Array.from(set).sort();
  }, [contactLabels]);

  const requiresMedia = useMemo(
    () => ["image", "video", "document"].includes(selectedTemplate?.headerType || "none"),
    [selectedTemplate],
  );
  const runtimeRequirements = selectedTemplate?.runtimeRequirements;

  useEffect(() => {
    setManualRecipients((prev) => {
      if (prev.length === 0) {
        return [
          {
            phone: "",
            variables: Array.from({ length: variableCount }, () => ""),
            mediaUrl: "",
            fileName: "",
            contactName: "",
            headerValue: "",
            buttonValues: Array.from({ length: runtimeRequirements?.buttonRequirements?.length || 0 }, () => ""),
            latitude: "", longitude: "", locationName: "", locationAddress: "",
          },
        ];
      }

      return prev.map((row) => ({
        ...row,
        variables: Array.from({ length: variableCount }, (_, i) => row.variables?.[i] || ""),
        buttonValues: Array.from({ length: runtimeRequirements?.buttonRequirements?.length || 0 }, (_, i) => row.buttonValues?.[i] || ""),
      }));
    });
  }, [variableCount, runtimeRequirements?.buttonRequirements?.length]);

  const previewBody = useMemo(() => {
    if (!selectedTemplate) return "Pilih template untuk melihat preview";

    const body = selectedTemplate.content || extractBodyTextFromComponents(selectedTemplate.components) || "";

    if (contacts.length > 0) {
      const contact = contacts[0];
      let preview = body;
      extractVariables(body).forEach((idx) => {
        const value =
          contact.variables?.[idx - 1] !== undefined
            ? contact.variables[idx - 1]
            : `{{${idx}}}`;
        preview = preview.split(`{{${idx}}}`).join(value);
      });
      return preview;
    }

    return body;
  }, [selectedTemplate, contacts]);

  const loadSenders = async () => {
    setSenderLoadState("loading");
    try {
      const result = await api.getNumbers();
      if (!result.success) {
        console.error("Failed to load broadcast senders:", "error" in result ? result.error : "Unknown error");
        setWhatsappNumbers([]);
        setSelectedNumber("");
        setSenderLoadState("error");
        return;
      }

      setWhatsappNumbers(result.data || []);
      setSelectedNumber((current) =>
        current && result.data.some((number: any) => number.id === current)
          ? current
          : result.data[0]?.id || "",
      );
      setSenderLoadState("loaded");
    } catch (error) {
      console.error("Failed to load broadcast senders:", error);
      setWhatsappNumbers([]);
      setSelectedNumber("");
      setSenderLoadState("error");
    }
  };

  const loadTemplates = async () => {
    setTemplateLoadState("loading");
    try {
      const result = await api.getBroadcastTemplates();
      if (!result.success) {
        console.error("Failed to load broadcast templates:", "error" in result ? result.error : "Unknown error");
        setTemplates([]);
        setSelectedTemplateId("");
        setTemplateLoadState("error");
        return;
      }

      const mapped = (result.data || [])
        .filter((template) => String(template.status || "").toLowerCase() === "approved" && template.runtimeSupport?.supported !== false)
        .map((template) => {
          const header = extractHeaderInfo(template.components);
          return {
            ...template,
            headerType: header.type,
            headerText: header.text || "",
            footerText: extractFooterText(template.components),
            buttons: extractButtons(template.components),
            previewExamples: extractPreviewExamples(template.components),
          } as LocalTemplate;
        })
        .sort(compareTemplates);

      setTemplates(mapped);
      setSelectedTemplateId((current) =>
        current && mapped.some((template) => template.id === current)
          ? current
          : mapped[0]?.id || "",
      );
      setTemplateLoadState("loaded");
    } catch (error) {
      console.error("Failed to load broadcast templates:", error);
      setTemplates([]);
      setSelectedTemplateId("");
      setTemplateLoadState("error");
    }
  };

  const loadInitialData = async () => {
    setLoading(true);
    try {
      await Promise.all([loadSenders(), loadTemplates()]);

      const billingRes = await api.getBilling();
      if (!("error" in billingRes)) {
        setCurrentTokens(Number(billingRes.data?.currentTokens ?? 0));
        const canonicalPrice = Number(billingRes.data?.tokenPrice);
        setTokenPrice(Number.isFinite(canonicalPrice) && canonicalPrice > 0 ? canonicalPrice : 0);
      }

      const contactsRes = await api.getOrgContacts({ page: 1, pageSize: 20 });
      if (contactsRes.success) {
        setAllOrgContacts(contactsRes.data.items);
        setOrgContactTotal(contactsRes.data.total);
        setOrgContactTotalPages(contactsRes.data.totalPages);
      }
      try {
        let labelsStr = localStorage.getItem(labelsKey);
        if (!labelsStr) {
          const oldLabels = localStorage.getItem("sipesa_contact_labels");
          if (oldLabels) {
            localStorage.setItem(labelsKey, oldLabels);
            labelsStr = oldLabels;
          }
        }
        if (labelsStr) {
          try {
            setContactLabels(JSON.parse(labelsStr));
          } catch { }
        }

        const res = await api.getContactLabels();
        if (res.success) {
          setContactLabels(res.data);
          localStorage.setItem(labelsKey, JSON.stringify(res.data));
        }
      } catch (e) {
        console.error(e);
      }
    } catch (error) {
      console.error("Error loading data:", error);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    const timeout = window.setTimeout(() => setDebouncedContactSearch(contactSearchQuery.trim()), 300);
    return () => window.clearTimeout(timeout);
  }, [contactSearchQuery]);

  useEffect(() => {
    if (uploadMethod !== "contacts") return;
    let active = true;
    void api.getOrgContacts({ page: orgContactPage, pageSize: 20, search: debouncedContactSearch || undefined }).then((result) => {
      if (!active || "error" in result) return;
      setAllOrgContacts(result.data.items);
      setOrgContactTotal(result.data.total);
      setOrgContactTotalPages(result.data.totalPages);
    });
    return () => { active = false; };
  }, [uploadMethod, orgContactPage, debouncedContactSearch]);

  useEffect(() => setOrgContactPage(1), [debouncedContactSearch]);

  const selectContactsByLabel = async (labelName: string, checked: boolean) => {
    if (!checked) {
      setSelectedLabels((labels) => labels.filter((label) => label !== labelName));
      setSelectedOrgContacts((selected) => Object.fromEntries(
        Object.entries(selected).filter(([, contact]: any) => (contact.label || contactLabels[contact.phone]) !== labelName),
      ));
      setSelectedContactIds((ids) => ids.filter((id) => {
        const contact = selectedOrgContacts[id];
        return !contact || (contact.label || contactLabels[contact.phone]) !== labelName;
      }));
      return;
    }

    const first = await api.getOrgContacts({ page: 1, pageSize: 100, label: labelName });
    if ("error" in first) {
      toast.error(first.error);
      return;
    }
    if (first.data.total > MAX_BROADCAST_RECIPIENTS) {
      toast.error(recipientLimitExceededMessage(first.data.total));
      return;
    }
    const rows = [...first.data.items];
    for (let page = 2; page <= first.data.totalPages; page += 1) {
      const next = await api.getOrgContacts({ page, pageSize: 100, label: labelName });
      if ("error" in next) {
        toast.error(next.error);
        return;
      }
      rows.push(...next.data.items);
    }
    const combinedIds = new Set([...selectedContactIds, ...rows.map((contact) => contact.id)]);
    if (combinedIds.size > MAX_BROADCAST_RECIPIENTS) {
      toast.error(recipientLimitExceededMessage(combinedIds.size));
      return;
    }
    setSelectedLabels((labels) => Array.from(new Set([...labels, labelName])));
    setSelectedContactIds((ids) => Array.from(new Set([...ids, ...rows.map((contact) => contact.id)])));
    setSelectedOrgContacts((selected) => ({
      ...selected,
      ...Object.fromEntries(rows.map((contact) => [contact.id, contact])),
    }));
  };

  const resetImportedContacts = () => {
    setCsvFile(null);
    setContacts([]);
    setUploadIssues([]);
    setDuplicateCount(0);
    setAllowDuplicateRecipients(false);
    setPreflightResult(null);
    setDuplicateRiskAcknowledged(false);
    setUploadStatus("idle");
    if (fileInputRef.current) fileInputRef.current.value = "";
  };

  const applyContactsResult = (result: { contacts: Contact[]; issues: UploadIssue[]; duplicateCount: number }) => {
    if (result.contacts.length > MAX_BROADCAST_RECIPIENTS) {
      toast.error(`${recipientLimitExceededMessage(result.contacts.length)} Data tidak dipotong otomatis.`);
      return false;
    }
    setContacts(result.contacts);
    setUploadIssues(result.issues);
    setDuplicateCount(result.duplicateCount);
    setAllowDuplicateRecipients(false);
    setUploadStatus(result.contacts.length > 0 ? "success" : "error");
    return true;
  };

  const handleFileUpload = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (!file) return;

    try {
      const text = await file.text();
      const result = parseContactsFromStructuredCsv(text, selectedTemplate);

      if (result.contacts.length === 0) {
        openResultModal(
          "error",
          "CSV tidak valid",
          "Tidak ada kontak valid yang bisa dipakai. Periksa format CSV kamu.",
        );
        return;
      }

      handleImportedContacts(result.contacts, result.issues, result.duplicateCount, file);
    } catch (error) {
      console.error("Error parsing CSV:", error);
      setUploadStatus("error");
      setContacts([]);
      setUploadIssues([]);
      setDuplicateCount(0);
      openResultModal("error", "Gagal membaca CSV", "Pastikan format file CSV sudah benar.");
    }
  };

  const handleSheetImport = async () => {
    if (!sheetUrl) {
      openResultModal("error", "URL belum diisi", "Masukkan URL Google Sheet terlebih dahulu.");
      return;
    }

    try {
      setLoading(true);
      const result = await api.importFromGoogleSheet(sheetUrl, sheetName);

      if ("error" in result) {
        setUploadStatus("error");
        openResultModal("error", "Import Google Sheet gagal", result.error);
        return;
      }

      setCsvFile(null);

      const seen = new Set<string>();
      let dupCount = 0;
      result.data.forEach((c) => {
        const norm = String(c.phone).replace(/\D/g, "");
        if (seen.has(norm)) {
          dupCount += 1;
        } else {
          seen.add(norm);
        }
      });

      handleImportedContacts(result.data, [], dupCount);
    } catch (error) {
      console.error("Error importing from sheet:", error);
      setUploadStatus("error");
      openResultModal("error", "Terjadi kesalahan", "Terjadi kesalahan saat import Google Sheet.");
    } finally {
      setLoading(false);
    }
  };

  const updateManualRow = (index: number, patch: Partial<ManualRecipient>) => {
    setManualRecipients((prev) => prev.map((row, i) => (i === index ? { ...row, ...patch } : row)));
  };

  const updateManualVariable = (rowIndex: number, varIndex: number, value: string) => {
    setManualRecipients((prev) =>
      prev.map((row, i) => {
        if (i !== rowIndex) return row;
        const variables = [...row.variables];
        variables[varIndex] = value;
        return { ...row, variables };
      }),
    );
  };
  const updateManualButtonValue = (rowIndex: number, valueIndex: number, value: string) => {
    setManualRecipients((rows) => rows.map((row, index) => index === rowIndex
      ? { ...row, buttonValues: row.buttonValues.map((item, itemIndex) => itemIndex === valueIndex ? value : item) }
      : row));
  };

  const addManualRecipient = () => {
    if (manualRecipients.length >= MAX_BROADCAST_RECIPIENTS) {
      toast.error(recipientLimitExceededMessage(manualRecipients.length + 1));
      return;
    }
    setManualRecipients((prev) => [
      ...prev,
      {
        phone: "",
        variables: Array.from({ length: variableCount }, () => ""),
        mediaUrl: "",
        fileName: "",
        contactName: "",
        headerValue: "",
        buttonValues: Array.from({ length: runtimeRequirements?.buttonRequirements?.length || 0 }, () => ""),
        latitude: "", longitude: "", locationName: "", locationAddress: "",
      },
    ]);
  };

  const removeManualRecipient = (index: number) => {
    setManualRecipients((prev) => {
      if (prev.length === 1) {
        return [
          {
            phone: "",
            variables: Array.from({ length: variableCount }, () => ""),
            mediaUrl: "",
            fileName: "",
            contactName: "",
            headerValue: "",
            buttonValues: Array.from({ length: runtimeRequirements?.buttonRequirements?.length || 0 }, () => ""),
            latitude: "", longitude: "", locationName: "", locationAddress: "",
          },
        ];
      }
      return prev.filter((_, i) => i !== index);
    });
  };

  const handleApplyManualRecipients = () => {
    const nextContacts: Contact[] = [];
    const issues: UploadIssue[] = [];
    const seenPhones = new Set<string>();
    let duplicates = 0;

    manualRecipients.forEach((row, index) => {
      const rowNumber = index + 1;
      const phone = normalizePhoneForImport(row.phone);
      const contactName = row.contactName.trim() || phone;

      if (!phone) {
        issues.push({ rowNumber, reason: "Nomor kosong" });
        return;
      }

      if (!/^62\d{8,15}$/.test(phone)) {
        issues.push({ rowNumber, reason: "Format nomor tidak valid" });
        return;
      }

      if (requiresMedia && !row.mediaUrl.trim()) {
        issues.push({
          rowNumber,
          reason: "Link media wajib diisi karena template memakai header media",
        });
        return;
      }
      if (runtimeRequirements?.headerTextVariableCount && !row.headerValue.trim()) {
        issues.push({ rowNumber, reason: "Nilai variabel header belum diisi" });
        return;
      }
      if ((runtimeRequirements?.buttonRequirements || []).some((_, requirementIndex) => !row.buttonValues[requirementIndex]?.trim())) {
        issues.push({ rowNumber, reason: "Parameter tombol belum diisi" });
        return;
      }
      if (runtimeRequirements?.requiresLocation) {
        const lat = Number(row.latitude); const lng = Number(row.longitude);
        if (!Number.isFinite(lat) || lat < -90 || lat > 90 || !Number.isFinite(lng) || lng < -180 || lng > 180 || !row.locationName.trim() || !row.locationAddress.trim()) {
          issues.push({ rowNumber, reason: "Lokasi belum lengkap" });
          return;
        }
      }

      if (seenPhones.has(phone)) {
        duplicates += 1;
      } else {
        seenPhones.add(phone);
      }

      nextContacts.push({
        name: contactName,
        phone,
        variables: row.variables.map((v) => v || ""),
        mediaUrl: row.mediaUrl.trim() || undefined,
        fileName: row.fileName.trim() || undefined,
        headerTextVariables: runtimeRequirements?.headerTextVariableCount ? [row.headerValue.trim()] : [],
        buttonValues: (runtimeRequirements?.buttonRequirements || []).map((requirement, requirementIndex) => ({ ...requirement, value: row.buttonValues[requirementIndex]?.trim() || "" })),
        location: runtimeRequirements?.requiresLocation ? { latitude: Number(row.latitude), longitude: Number(row.longitude), name: row.locationName.trim(), address: row.locationAddress.trim() } : undefined,
        rowNumber,
      });
    });

    if (nextContacts.length > MAX_BROADCAST_RECIPIENTS) {
      openResultModal(
        "error",
        "Terlalu banyak penerima",
        `${recipientLimitExceededMessage(nextContacts.length)} Data tidak dipotong otomatis.`,
      );
      return;
    }

    setCsvFile(null);
    handleImportedContacts(nextContacts, issues, duplicates);
  };

  const downloadSampleCSV = () => {
    const varsCount = selectedTemplate
      ? extractVariables(selectedTemplate.content || extractBodyTextFromComponents(selectedTemplate.components) || "").length
      : 2;

    const headers = [
      "Nomor",
      ...Array.from({ length: Math.max(varsCount, 2) }, (_, i) => `Var${i + 1}`),
      "follow_media",
      "filename",
      ...(runtimeRequirements?.headerTextVariableCount ? ["header_var1"] : []),
      ...(runtimeRequirements?.buttonRequirements || []).map((_, index) => `button_param${index + 1}`),
      ...(runtimeRequirements?.requiresLocation ? ["latitude", "longitude", "location_name", "location_address"] : []),
      "contactname",
    ];

    const row1 = [
      "6281234567890",
      ...Array.from(
        { length: Math.max(varsCount, 2) },
        (_, i) => selectedTemplate?.previewExamples?.[i + 1] || `Contoh ${i + 1}`,
      ),
      requiresMedia ? "https://drive.google.com/uc?export=download&id=xxxxx" : "",
      requiresMedia && selectedTemplate?.headerType === "document" ? "Dokumen Contoh.pdf" : "",
      ...(runtimeRequirements?.headerTextVariableCount ? ["INV-2026-001"] : []),
      ...(runtimeRequirements?.buttonRequirements || []).map((requirement) => requirement.type === "COPY_CODE" ? "PROMO2026" : "ABC123"),
      ...(runtimeRequirements?.requiresLocation ? ["-6.597", "106.806", "Sekolah Pesat", "Bogor"] : []),
      "Bapak/Ibu Fulan",
    ];

    const row2 = [
      "6289876543210",
      ...Array.from(
        { length: Math.max(varsCount, 2) },
        (_, i) => selectedTemplate?.previewExamples?.[i + 1] || `Contoh ${i + 1}`,
      ),
      "",
      "",
      ...(runtimeRequirements?.headerTextVariableCount ? ["INV-2026-002"] : []),
      ...(runtimeRequirements?.buttonRequirements || []).map((requirement) => requirement.type === "COPY_CODE" ? "PROMO2026" : "XYZ789"),
      ...(runtimeRequirements?.requiresLocation ? ["-6.2", "106.8", "Lokasi", "Jakarta"] : []),
      "Orang Tua Siswa",
    ];

    const csvContent = [headers.join(","), row1.join(","), row2.join(",")].join("\n");

    const blob = new Blob([csvContent], { type: "text/csv;charset=utf-8;" });
    const url = window.URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "sample-broadcast.csv";
    a.click();
    window.URL.revokeObjectURL(url);
  };

  const estimatedCost = contacts.length * tokenPrice;
  const scheduleInfoText = scheduleEnabled
    ? `${scheduleDate} ${scheduleTime} — ${localTimezoneLabel}`
    : "Kirim sekarang";

  const handleSendBroadcast = async () => {
    setDuplicateRiskAcknowledged(false);
    if (!selectedNumber || !selectedTemplate || contacts.length === 0) {
      openResultModal("error", "Data belum lengkap", "Pastikan nomor WA, template, dan kontak sudah dipilih.");
      return;
    }

    if (contacts.length > MAX_BROADCAST_RECIPIENTS) {
      openResultModal(
        "error",
        "Terlalu banyak penerima",
        recipientLimitExceededMessage(contacts.length),
      );
      return;
    }

    const invalidMediaRows = requiresMedia
      ? contacts.filter((c) => !String(c.mediaUrl || "").trim()).map((c) => c.rowNumber).filter(Boolean)
      : [];

    if (invalidMediaRows.length > 0) {
      openResultModal(
        "error",
        "Media header belum lengkap",
        `Template ini butuh media header. Baris yang belum punya follow_media: ${invalidMediaRows.slice(0, 10).join(", ")}`,
      );
      return;
    }
    const incompleteRuntimeRows = contacts.filter((contact) => {
      if (runtimeRequirements?.headerTextVariableCount && !contact.headerTextVariables?.[0]?.trim()) return true;
      if ((runtimeRequirements?.buttonRequirements || []).length && (contact.buttonValues?.some((item) => !item.value.trim()) || contact.buttonValues?.length !== runtimeRequirements?.buttonRequirements.length)) return true;
      if (runtimeRequirements?.requiresLocation) {
        const location = contact.location;
        if (!location || !Number.isFinite(location.latitude) || location.latitude < -90 || location.latitude > 90 || !Number.isFinite(location.longitude) || location.longitude < -180 || location.longitude > 180 || !location.name || !location.address) return true;
      }
      return false;
    });
    if (incompleteRuntimeRows.length) {
      openResultModal("error", "Parameter runtime belum lengkap", "Isi nilai header, tombol, atau lokasi melalui input manual/CSV sebelum mengirim.");
      return;
    }

    if (scheduleEnabled) {
      if (!scheduleDate || !scheduleTime) {
        openResultModal("error", "Jadwal belum lengkap", "Tanggal dan waktu jadwal wajib diisi.");
        return;
      }

      const scheduledAt = formatLocalScheduledAt(scheduleDate, scheduleTime);
      if (!scheduledAt) {
        openResultModal("error", "Format jadwal tidak valid", "Periksa kembali tanggal dan waktu pengiriman.");
        return;
      }

      if (Date.parse(scheduledAt) <= Date.now()) {
        openResultModal("error", "Waktu jadwal tidak valid", "Waktu jadwal harus lebih besar dari waktu sekarang.");
        return;
      }
    }

    setCheckingDuplicateRisk(true);
    try {
      const riskResult = await api.checkBroadcastPreflight({
        numberId: selectedNumber,
        templateId: selectedTemplate.id,
        contacts,
      });
      if (!riskResult.success) {
        openResultModal(
          "error",
          "Pemeriksaan pengiriman ulang gagal",
          `Broadcast belum dibuat. ${riskResult.error}`,
        );
        return;
      }
      setPreflightResult(riskResult.data);
    } finally {
      setCheckingDuplicateRisk(false);
    }
  };

  const confirmSendBroadcast = async () => {
    if (sendInFlightRef.current) return;
    if (!selectedTemplate) return;
    if (contacts.length > MAX_BROADCAST_RECIPIENTS) {
      setConfirmOpen(false);
      openResultModal(
        "error",
        "Terlalu banyak penerima",
        recipientLimitExceededMessage(contacts.length),
      );
      return;
    }

    setConfirmOpen(false);
    sendInFlightRef.current = true;
    setSending(true);

    try {
      let scheduledAt: string | null = null;
      if (scheduleEnabled && scheduleDate && scheduleTime) {
        scheduledAt = formatLocalScheduledAt(scheduleDate, scheduleTime);
        if (!scheduledAt || Date.parse(scheduledAt) <= Date.now()) {
          openResultModal("error", "Jadwal tidak valid", "Waktu broadcast harus berada di masa depan.");
          return;
        }
      }

      const attempt = ensureBroadcastCreateAttempt(createAttemptRef.current, {
        numberId: selectedNumber,
        templateId: selectedTemplate.id,
        contacts,
        scheduledAt,
        allowDuplicates: allowDuplicateRecipients,
        duplicateRiskAcknowledged,
      });
      createAttemptRef.current = attempt;

      const result = await api.sendBroadcastWithTemplate({
        numberId: selectedNumber,
        templateId: selectedTemplate.id,
        contacts,
        scheduled: scheduledAt,
        allowDuplicates: allowDuplicateRecipients,
        duplicateRiskAcknowledged,
        idempotencyKey: attempt.idempotencyKey,
      });

      if ("error" in result) {
        openResultModal("error", "Broadcast gagal", result.error);
        return;
      }

      const newBroadcastId = result.data?.id || null;
      createAttemptRef.current = null;
      setActiveBroadcastId(newBroadcastId);

      if (scheduledAt) {
        openResultModal(
          "success",
          "Broadcast dijadwalkan",
          `Broadcast berhasil dijadwalkan untuk ${formatRecipientCount(contacts.length)} kontak.`,
        );
      } else {
        if (newBroadcastId) {
          setProgressModalOpen(true);
        }
      }

      // Do NOT reset imported contacts immediately to prevent preview from disappearing
      setScheduleEnabled(false);
      setScheduleDate("");
      setScheduleTime("");
      setManualRecipients([
        {
          phone: "",
          variables: Array.from({ length: variableCount }, () => ""),
          mediaUrl: "",
          fileName: "",
          contactName: "",
          headerValue: "",
          buttonValues: Array.from({ length: runtimeRequirements?.buttonRequirements?.length || 0 }, () => ""),
          latitude: "", longitude: "", locationName: "", locationAddress: "",
        },
      ]);

      const billingRes = await api.getBilling();
      if (!("error" in billingRes)) {
        setCurrentTokens(Number(billingRes.data?.currentTokens ?? 0));
        const canonicalPrice = Number(billingRes.data?.tokenPrice);
        setTokenPrice(Number.isFinite(canonicalPrice) && canonicalPrice > 0 ? canonicalPrice : 0);
      }

      onBroadcastSent?.();
    } catch (error) {
      console.error("Error sending broadcast:", error);
      openResultModal("error", "Terjadi kesalahan", "Terjadi kesalahan saat memproses broadcast.");
    } finally {
      sendInFlightRef.current = false;
      setSending(false);
    }
  };

  return (
    <div className="w-full p-6 md:p-8 bg-white">
      <div className="mb-8 flex items-center justify-between gap-4 flex-wrap">
        <div>
          <h1 className="text-2xl font-extrabold text-slate-900 tracking-tight leading-tight">Kirim Broadcast</h1>
          <p className="text-sm text-slate-500 mt-1.5 leading-relaxed break-words whitespace-normal max-w-2xl">
            Kirim pesan massal menggunakan template yang sudah disetujui.
          </p>
        </div>
        <Button onClick={onViewHistory} variant="outline">
          <FileText className="w-4 h-4 mr-2" />
          Lihat Riwayat
        </Button>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        <div className="lg:col-span-2 space-y-6">
          <Card className="p-6">
            <div className="flex items-center gap-3 mb-4">
              <div className="w-8 h-8 rounded-full bg-primary text-white flex items-center justify-center font-medium">1</div>
              <h3>Pilih Nomor Pengirim</h3>
            </div>
            {senderLoadState === "loading" ? (
              <div className="rounded-lg border border-slate-200 bg-slate-50 p-4 text-sm text-slate-600 flex items-center gap-2">
                <Loader2 className="w-4 h-4 animate-spin" /> Memuat nomor pengirim…
              </div>
            ) : senderLoadState === "error" ? (
              <div className="rounded-lg border border-red-200 bg-red-50 p-4 text-sm text-red-700 space-y-3">
                <p>Nomor pengirim gagal dimuat. Periksa koneksi lalu coba lagi.</p>
                <Button type="button" variant="outline" size="sm" onClick={() => void loadSenders()}>
                  <RefreshCw className="w-4 h-4 mr-2" /> Coba Lagi
                </Button>
              </div>
            ) : whatsappNumbers.length === 0 ? (
              <div className="rounded-lg border border-amber-200 bg-amber-50 p-4 text-sm text-amber-800">
                Belum ada nomor WhatsApp aktif. Tambahkan atau aktifkan nomor sebelum membuat broadcast.
              </div>
            ) : (
              <select className="w-full p-3 border rounded-lg" value={selectedNumber} onChange={(e) => setSelectedNumber(e.target.value)}>
                <option value="">Pilih nomor WhatsApp</option>
                {whatsappNumbers.map((num) => (
                  <option key={num.id} value={num.id}>
                    {num.name} - {num.number}
                  </option>
                ))}
              </select>
            )}
          </Card>

          <Card className="p-6">
            <div className="flex items-center gap-3 mb-4">
              <div className="w-8 h-8 rounded-full bg-primary text-white flex items-center justify-center font-medium">2</div>
              <h3>Pilih Template Pesan</h3>
            </div>

            {templateLoadState === "loading" ? (
              <div className="rounded-lg border border-slate-200 bg-slate-50 p-4 text-sm text-slate-600 flex items-center gap-2">
                <Loader2 className="w-4 h-4 animate-spin" /> Memuat template…
              </div>
            ) : templateLoadState === "error" ? (
              <div className="rounded-lg border border-red-200 bg-red-50 p-4 text-sm text-red-700 space-y-3">
                <p>Template broadcast gagal dimuat. Periksa koneksi lalu coba lagi.</p>
                <Button type="button" variant="outline" size="sm" onClick={() => void loadTemplates()}>
                  <RefreshCw className="w-4 h-4 mr-2" /> Coba Lagi
                </Button>
              </div>
            ) : templates.length === 0 || availableTemplates.length === 0 ? (
              <div className="rounded-lg border border-amber-200 bg-amber-50 p-4 text-sm text-amber-800">
                Belum ada template berstatus approved yang dapat dipakai untuk broadcast.
              </div>
            ) : (
              <select
                className="w-full p-3 border rounded-lg bg-white"
                value={selectedTemplateId}
                onChange={(e) => setSelectedTemplateId(e.target.value)}
              >
                <option value="">Pilih template</option>
                {availableTemplates.map((template) => (
                  <option key={template.id} value={template.id}>
                    {template.name}
                  </option>
                ))}
              </select>
            )}
          </Card>

          <Card className="p-6">
            <div className="flex items-center gap-3 mb-4">
              <div className="w-8 h-8 rounded-full bg-primary text-white flex items-center justify-center font-medium">3</div>
              <h3>Daftar Penerima</h3>
            </div>

            <div className="flex gap-2 mb-4 flex-wrap">
              <Button variant={uploadMethod === "csv" ? "default" : "outline"} onClick={() => setUploadMethod("csv")} className="flex-1 min-w-[100px]">
                Upload CSV
              </Button>
              <Button variant={uploadMethod === "sheet" ? "default" : "outline"} onClick={() => setUploadMethod("sheet")} className="flex-1 min-w-[100px]">
                Google Sheet
              </Button>
              <Button variant={uploadMethod === "manual" ? "default" : "outline"} onClick={() => setUploadMethod("manual")} className="flex-1 min-w-[100px]">
                Input Manual
              </Button>
              <Button variant={uploadMethod === "contacts" ? "default" : "outline"} onClick={() => setUploadMethod("contacts")} className="flex-1 min-w-[100px]">
                Pilih dari Kontak
              </Button>
            </div>

            {uploadMethod === "csv" && (
              <div className="space-y-4">
                {csvFile ? (
                  <div className="border rounded-lg p-4 bg-slate-50">
                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0">
                        <div className="font-medium text-sm truncate">{csvFile.name}</div>
                        <div className="text-xs text-slate-500 mt-1">
                          {formatRecipientCount(contacts.length)} baris penerima
                          {duplicateCount > 0
                            ? allowDuplicateRecipients
                              ? ` • ${formatRecipientCount(duplicateCount)} nomor berulang disetujui`
                              : ` • ${formatRecipientCount(duplicateCount)} nomor berulang terdeteksi`
                            : ""}
                          {uploadIssues.length > 0 ? ` • ${uploadIssues.length} baris bermasalah` : ""}
                        </div>
                      </div>

                      <button
                        type="button"
                        onClick={resetImportedContacts}
                        className="w-8 h-8 rounded-full flex items-center justify-center text-red-500 hover:bg-red-100 shrink-0"
                        title="Hapus CSV"
                      >
                        <X className="w-4 h-4" />
                      </button>
                    </div>
                  </div>
                ) : (
                  <div className="border-2 border-dashed border-gray-300 rounded-lg text-center">
                    <input
                      ref={fileInputRef}
                      type="file"
                      accept=".csv"
                      onChange={handleFileUpload}
                      className="hidden"
                      id="csv-upload"
                    />

                    <div className="flex items-center justify-center">
                      <label
                        htmlFor="csv-upload"
                        className="flex items-center justify-center w-full py-10 rounded-lg hover:border-indigo-500 hover:bg-gray-50 transition-all cursor-pointer group"
                      >
                        <Upload className="w-5 h-5 text-gray-600 group-hover:scale-110 transition-transform" />
                        <div className="text-center">
                          <span className="text-gray-700">
                            Upload
                          </span>
                        </div>
                      </label>
                    </div>
                  </div>
                )}
                <p className="text-sm text-muted-foreground text-center mt-2">
                  Format: Nomor, Var1, Var2, Var3, Var4, Var5, follow_media, filename, contactname
                </p>
                <Button variant="ghost" onClick={downloadSampleCSV} className="w-full">
                  Download Sample CSV
                </Button>
              </div>
            )}

            {uploadMethod === "sheet" && (
              <div className="space-y-4">
                <div>
                  <Label>URL Google Sheet</Label>
                  <Input
                    placeholder="https://docs.google.com/spreadsheets/d/..."
                    value={sheetUrl}
                    onChange={(e) => setSheetUrl(e.target.value)}
                    className="mt-2"
                  />
                </div>
                <div>
                  <Label>Nama Sheet / Tab (Opsional)</Label>
                  <Input
                    placeholder="Contoh: Sheet1 (kosongkan untuk sheet/tab pertama)"
                    value={sheetName}
                    onChange={(e) => setSheetName(e.target.value)}
                    className="mt-2"
                  />
                  <p className="text-xs text-muted-foreground mt-2">
                    Pastikan Google Sheet sudah di-share dengan "Anyone with the link can view"
                  </p>
                </div>
                <Button onClick={handleSheetImport} className="w-full">
                  Import dari Google Sheet
                </Button>
              </div>
            )}

            {uploadMethod === "manual" && (
              <div className="space-y-4">
                {manualRecipients.map((row, rowIndex) => (
                  <div key={rowIndex} className="border rounded-xl p-4 space-y-4 bg-slate-50">
                    <div className="flex items-center justify-between">
                      <div className="font-medium">Penerima {rowIndex + 1}</div>
                      <button
                        type="button"
                        onClick={() => removeManualRecipient(rowIndex)}
                        className="w-8 h-8 rounded-full flex items-center justify-center text-red-500 hover:bg-red-100"
                        title="Hapus penerima"
                      >
                        <Trash2 className="w-4 h-4" />
                      </button>
                    </div>

                    <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                      <div>
                        <Label>Nomor</Label>
                        <Input
                          placeholder="62812xxxx"
                          value={row.phone}
                          onChange={(e) => updateManualRow(rowIndex, { phone: e.target.value })}
                          className="mt-2"
                        />
                      </div>
                      <div>
                        <Label>Nama Kontak</Label>
                        <Input
                          placeholder="Opsional"
                          value={row.contactName}
                          onChange={(e) => updateManualRow(rowIndex, { contactName: e.target.value })}
                          className="mt-2"
                        />
                      </div>
                    </div>

                    {variableCount > 0 && (
                      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                        {Array.from({ length: variableCount }, (_, varIndex) => (
                          <div key={varIndex}>
                            <Label>{`Var${varIndex + 1}`}</Label>
                            <Input
                              placeholder={selectedTemplate?.previewExamples?.[varIndex + 1] || `Contoh ${varIndex + 1}`}
                              value={row.variables[varIndex] || ""}
                              onChange={(e) => updateManualVariable(rowIndex, varIndex, e.target.value)}
                              className="mt-2"
                            />
                          </div>
                        ))}
                      </div>
                    )}

                    {requiresMedia && (
                      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                        <div>
                          <Label>Link Media</Label>
                          <Input
                            placeholder="https://..."
                            value={row.mediaUrl}
                            onChange={(e) => updateManualRow(rowIndex, { mediaUrl: e.target.value })}
                            className="mt-2"
                          />
                        </div>
                        <div>
                          <Label>Filename</Label>
                          <Input
                            placeholder={selectedTemplate?.headerType === "document" ? "Dokumen.pdf" : "Opsional"}
                            value={row.fileName}
                            onChange={(e) => updateManualRow(rowIndex, { fileName: e.target.value })}
                            className="mt-2"
                          />
                        </div>
                      </div>
                    )}
                    {Boolean(runtimeRequirements?.headerTextVariableCount) && <div><Label>Nilai Header {`{{1}}`}</Label><Input className="mt-2" placeholder="INV-2026-001" value={row.headerValue} onChange={(e) => updateManualRow(rowIndex, { headerValue: e.target.value })} /></div>}
                    {(runtimeRequirements?.buttonRequirements || []).length > 0 && <div className="grid grid-cols-1 gap-4 md:grid-cols-2">{runtimeRequirements?.buttonRequirements.map((requirement, valueIndex) => <div key={`${requirement.type}-${requirement.index}`}><Label>{requirement.type === "COPY_CODE" ? "Kode promo" : "Suffix URL"}</Label><Input className="mt-2" value={row.buttonValues[valueIndex] || ""} onChange={(e) => updateManualButtonValue(rowIndex, valueIndex, e.target.value)} /></div>)}</div>}
                    {runtimeRequirements?.requiresLocation && <div className="grid grid-cols-1 gap-4 md:grid-cols-2"><div><Label>Latitude</Label><Input className="mt-2" type="number" min={-90} max={90} step="any" value={row.latitude} onChange={(e) => updateManualRow(rowIndex, { latitude: e.target.value })} /></div><div><Label>Longitude</Label><Input className="mt-2" type="number" min={-180} max={180} step="any" value={row.longitude} onChange={(e) => updateManualRow(rowIndex, { longitude: e.target.value })} /></div><div><Label>Nama Lokasi</Label><Input className="mt-2" value={row.locationName} onChange={(e) => updateManualRow(rowIndex, { locationName: e.target.value })} /></div><div><Label>Alamat Lokasi</Label><Input className="mt-2" value={row.locationAddress} onChange={(e) => updateManualRow(rowIndex, { locationAddress: e.target.value })} /></div></div>}
                  </div>
                ))}

                <div className="flex flex-col sm:flex-row gap-3">
                  <Button
                    variant="outline"
                    onClick={addManualRecipient}
                    disabled={manualRecipients.length >= MAX_BROADCAST_RECIPIENTS}
                    className="w-full sm:flex-1"
                  >
                    <Plus className="w-4 h-4 mr-2" />
                    Tambah Penerima
                  </Button>
                  <Button onClick={handleApplyManualRecipients} className="w-full sm:flex-1">
                    Gunakan Data Manual
                  </Button>
                </div>
                <p className="text-xs text-slate-500">
                  {formatRecipientCount(manualRecipients.length)} baris input • maksimal {formatRecipientCount(MAX_BROADCAST_RECIPIENTS)} penerima per broadcast
                </p>
              </div>
            )}

            {uploadMethod === "contacts" && (
              <div className="space-y-4">
                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                  {/* Left Column: Select by Label */}
                  <div className="border border-slate-200 bg-slate-50/50 p-4 rounded-xl space-y-3">
                    <Label className="text-slate-800 font-bold">Pilih Berdasarkan Label</Label>
                    {uniqueLabels.length === 0 ? (
                      <p className="text-xs text-slate-400 italic">Belum ada label kontak</p>
                    ) : (
                      <div className="space-y-2 max-h-48 overflow-y-auto pr-1">
                        {uniqueLabels.map((labelName) => {
                          const count = Object.values(contactLabels).filter((label) => label === labelName).length;
                          const isLabelChecked = selectedLabels.includes(labelName);

                          return (
                            <label key={labelName} className="flex items-center gap-2.5 p-2 bg-white border border-slate-200 rounded-lg hover:bg-slate-50 cursor-pointer transition-colors text-xs font-semibold text-slate-700">
                              <input
                                type="checkbox"
                                checked={isLabelChecked}
                                onChange={(e) => void selectContactsByLabel(labelName, e.target.checked)}
                                className="rounded border-slate-300 text-primary focus:ring-primary w-4 h-4 cursor-pointer"
                              />
                              <span className="flex-1 truncate">{labelName}</span>
                              <span className="text-xs text-slate-400 font-medium px-2 py-0.5 rounded-full bg-slate-100 border">{count} kontak</span>
                            </label>
                          );
                        })}
                      </div>
                    )}
                  </div>

                  {/* Right Column: Select Individual Contacts */}
                  <div className="border border-slate-200 bg-slate-50/50 p-4 rounded-xl space-y-3 flex flex-col">
                    <Label className="text-slate-800 font-bold">Pilih Kontak Individu</Label>
                    <Input
                      placeholder="Cari nama atau nomor..."
                      value={contactSearchQuery}
                      onChange={(e) => setContactSearchQuery(e.target.value)}
                      className="h-8 text-xs rounded-lg bg-white"
                    />
                    {allOrgContacts.length === 0 ? (
                      <p className="text-xs text-slate-400 italic py-2">Belum ada kontak disimpan</p>
                    ) : (
                      <div className="space-y-2 max-h-40 overflow-y-auto pr-1 flex-1">
                        {allOrgContacts.map((c) => (
                            <label key={c.id} className="flex items-center gap-2.5 p-2 bg-white border border-slate-200 rounded-lg hover:bg-slate-50 cursor-pointer transition-colors text-xs font-semibold text-slate-700">
                              <input
                                type="checkbox"
                                checked={selectedContactIds.includes(c.id)}
                                onChange={(e) => {
                                  if (e.target.checked) {
                                    if (selectedContactIds.length >= MAX_BROADCAST_RECIPIENTS) {
                                      toast.error(recipientLimitExceededMessage(selectedContactIds.length + 1));
                                      return;
                                    }
                                    setSelectedContactIds([...selectedContactIds, c.id]);
                                    setSelectedOrgContacts((selected) => ({ ...selected, [c.id]: c }));
                                  } else {
                                    setSelectedContactIds(selectedContactIds.filter(id => id !== c.id));
                                    setSelectedOrgContacts((selected) => {
                                      const next = { ...selected };
                                      delete next[c.id];
                                      return next;
                                    });
                                    const cLabel = contactLabels[c.phone];
                                    if (cLabel) {
                                      setSelectedLabels(prev => prev.filter(l => l !== cLabel));
                                    }
                                  }
                                }}
                                className="rounded border-slate-300 text-primary focus:ring-primary w-4 h-4 cursor-pointer"
                              />
                              <div className="flex-1 min-w-0">
                                <p className="truncate">{c.name}</p>
                                <p className="text-xs text-slate-400 font-medium">{c.phone.startsWith("+") ? c.phone : `+${c.phone}`}</p>
                              </div>
                              {(c.label || contactLabels[c.phone]) && (
                                <span className="text-xs font-bold text-primary bg-primary/10 border border-primary/20 px-1.5 py-0.5 rounded-full">{c.label || contactLabels[c.phone]}</span>
                              )}
                            </label>
                          ))}
                      </div>
                    )}
                    <div className="flex items-center justify-between text-[11px] text-slate-500 pt-1">
                      <span>{formatRecipientCount(orgContactTotal)} kontak</span>
                      <div className="flex items-center gap-2">
                        <button type="button" disabled={orgContactPage <= 1} onClick={() => setOrgContactPage((page) => Math.max(1, page - 1))} className="disabled:opacity-30">Sebelumnya</button>
                        <span>{orgContactPage}/{orgContactTotalPages}</span>
                        <button type="button" disabled={orgContactPage >= orgContactTotalPages} onClick={() => setOrgContactPage((page) => Math.min(orgContactTotalPages, page + 1))} className="disabled:opacity-30">Berikutnya</button>
                      </div>
                    </div>
                  </div>
                </div>

                <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4 pt-2 border-t border-slate-100">
                  <span className="text-xs font-bold text-slate-600">
                    {formatRecipientCount(selectedContactIds.length)} kontak dipilih
                  </span>
                  <div className="flex flex-col sm:flex-row gap-2 w-full sm:w-auto">
                    <Button
                      onClick={() => {
                        if (selectedContactIds.length > MAX_BROADCAST_RECIPIENTS) {
                          toast.error(recipientLimitExceededMessage(selectedContactIds.length));
                          return;
                        }
                        const selectedContacts = selectedContactIds.map((id) => selectedOrgContacts[id]).filter(Boolean);
                        const mapped = selectedContacts.map((c, idx) => ({
                          name: c.name,
                          phone: c.phone,
                          variables: Array.from({ length: variableCount }, () => ""),
                          mediaUrl: "",
                          fileName: "",
                          rowNumber: idx + 1
                        }));
                        applyContactsResult({ contacts: mapped, issues: [], duplicateCount: 0 });
                        toast.success(`Berhasil menerapkan ${mapped.length} penerima.`);
                      }}
                      disabled={selectedContactIds.length === 0}
                      className="bg-primary hover:bg-primary/95 text-white w-full sm:w-auto text-center"
                    >
                      Gunakan Kontak Terpilih
                    </Button>
                    <Button
                      variant="outline"
                      onClick={() => {
                        setSelectedContactIds([]);
                        setSelectedLabels([]);
                        setSelectedOrgContacts({});
                      }}
                      className="border-slate-200 text-slate-500 hover:bg-slate-50 w-full sm:w-auto"
                    >
                      Reset Pilihan
                    </Button>
                  </div>
                </div>
              </div>
            )}

            {/* Laporan Final Penerima Broadcast */}
            {contacts.length > 0 && (
              <div className="mt-5 border border-slate-200 rounded-xl bg-slate-50/80 p-4 flex items-center justify-between gap-3">
                <div className="flex items-center gap-2.5">
                  <div className="w-9 h-9 rounded-lg bg-emerald-100 flex items-center justify-center shrink-0">
                    <CheckCircle className="w-5 h-5 text-emerald-600" />
                  </div>
                  <div>
                    <h4 className="font-bold text-slate-900 text-sm">
                    {formatRecipientCount(contacts.length)} nomor siap di broadcast
                    </h4>
                    <p className="text-xs text-slate-500 mt-0.5">
                      Valid: {formatRecipientCount(validationSummary.validCount)} • Ditolak/bermasalah: {formatRecipientCount(validationSummary.total - validationSummary.validCount)}
                      {duplicateCount > 0 ? ` • Nomor berulang: ${formatRecipientCount(duplicateCount)}` : ""}
                    </p>
                  </div>
                </div>

                <button
                  type="button"
                  onClick={resetImportedContacts}
                  className="w-8 h-8 rounded-lg flex items-center justify-center text-slate-400 hover:text-red-600 hover:bg-red-50 transition-colors shrink-0"
                  title="Batalkan / Hapus Penerima"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
            )}

            {uploadIssues.length > 0 && (
              <div className="bg-red-50 border border-red-200 rounded-lg p-4 mt-4">
                <div className="flex items-center gap-2 text-red-700 mb-2">
                  <AlertCircle className="w-5 h-5" />
                  <p className="font-medium">{uploadIssues.length} baris bermasalah</p>
                </div>
                <div className="text-sm text-red-700 space-y-1 max-h-40 overflow-auto">
                  {uploadIssues.slice(0, 10).map((issue, idx) => (
                    <div key={idx}>
                      Baris {issue.rowNumber}: {issue.reason}
                    </div>
                  ))}
                  {uploadIssues.length > 10 && <div>Dan {uploadIssues.length - 10} baris lainnya...</div>}
                </div>
              </div>
            )}

            {uploadStatus === "error" && contacts.length === 0 && (
              <div className="bg-red-50 border border-red-200 rounded-lg p-4 mt-4">
                <div className="flex items-center gap-2 text-red-700">
                  <AlertCircle className="w-5 h-5" />
                  <p className="font-medium">Gagal memuat kontak</p>
                </div>
              </div>
            )}
          </Card>

          <Card className="p-6">
            <div className="flex items-center gap-3 mb-4">
              <div className="w-8 h-8 rounded-full bg-primary text-white flex items-center justify-center font-medium">4</div>
              <h3>Jadwalkan Pengiriman (Opsional)</h3>
            </div>

            <div className="flex items-center gap-3 mb-4">
              <input type="checkbox" checked={scheduleEnabled} onChange={(e) => setScheduleEnabled(e.target.checked)} className="w-4 h-4" />
              <label>Jadwalkan broadcast untuk waktu tertentu</label>
            </div>

            {scheduleEnabled && (
              <div className="grid grid-cols-2 gap-4">
                <div>
                  <Label>Tanggal</Label>
                  <Input
                    type="date"
                    value={scheduleDate}
                    onChange={(e) => setScheduleDate(e.target.value)}
                    min={localScheduleMinDate}
                    className="mt-2"
                  />
                </div>
                <div>
                  <Label>Waktu</Label>
                  <Input type="time" value={scheduleTime} onChange={(e) => setScheduleTime(e.target.value)} className="mt-2" />
                </div>
                <p className="col-span-2 text-xs text-slate-500">
                  Jadwal menggunakan waktu lokal perangkat: {localTimezoneLabel}. Waktu pilihan tidak dikonversi diam-diam.
                </p>
              </div>
            )}
          </Card>

          <Card className="p-6 bg-primary text-white">
            <div className="flex items-center justify-between gap-4">
              <div>
                <h3 className="text-white mb-2">Siap Kirim Broadcast</h3>
                <p className="text-sm opacity-90">
                  {formatRecipientCount(contacts.length)} penerima • butuh {formatRecipientCount(requiredTokens)} token • saldo {formatRecipientCount(currentTokens)} token
                </p>

                {!hasEnoughTokens && contacts.length > 0 && (
                  <p className="text-xs mt-2 text-red-100">
                    Token tidak cukup. Tambah {requiredTokens - currentTokens} token lagi.
                  </p>
                )}
              </div>

              <Button
                onClick={handleSendBroadcast}
                disabled={
                  sending ||
                  checkingDuplicateRisk ||
                  senderLoadState !== "loaded" ||
                  templateLoadState !== "loaded" ||
                  !selectedNumber ||
                  !selectedTemplate ||
                  contacts.length === 0 ||
                  isRecipientLimitExceeded ||
                  tokenPrice <= 0 ||
                  !hasEnoughTokens
                }
                className="bg-white text-primary hover:bg-accent transition-colors"
              >
                {checkingDuplicateRisk ? "Memeriksa riwayat..." : sending ? "Mengirim..." : (
                  <>
                    {scheduleEnabled ? <Calendar className="w-4 h-4 mr-2" /> : <Send className="w-4 h-4 mr-2" />}
                    {scheduleEnabled ? "Jadwalkan" : "Kirim Sekarang"}
                  </>
                )}
              </Button>
            </div>
          </Card>
        </div>

        <div>
          <Card className="p-6 sticky top-6">
            <div className="flex items-center gap-2 mb-4">
              <FileText className="w-4 h-4" />
              <h3>Preview Template</h3>
            </div>

            {selectedTemplate ? (
              <div className="space-y-4">
                <div>
                  <h4 className="mb-1">{selectedTemplate.name}</h4>
                  {contacts.length > 0 && (
                    <div className="text-xs text-slate-500">Preview untuk: {contacts[0].name}</div>
                  )}
                </div>

                <WhatsAppBubblePreview
                  headerType={selectedTemplate.headerType || "none"}
                  headerText={selectedTemplate.headerText}
                  body={previewBody}
                  footer={selectedTemplate.footerText}
                  buttons={selectedTemplate.buttons}
                />
              </div>
            ) : (
              <div className="text-center text-muted-foreground py-8">
                <AlertCircle className="w-12 h-12 mx-auto mb-3 opacity-20" />
                <p className="text-sm">Pilih template untuk melihat preview</p>
              </div>
            )}
          </Card>
        </div>
      </div>

      <AppModal
        open={!!preflightResult}
        title="Ringkasan Pre-flight Broadcast"
        description="Blocker harus diperbaiki. Warning dapat dilanjutkan setelah konfirmasi; informasi tidak menghalangi pengiriman."
        onClose={() => setPreflightResult(null)}
        maxWidthClassName="max-w-lg"
        scrollBody
        footer={(
          <div className="flex justify-end gap-3">
            <Button variant="outline" onClick={() => setPreflightResult(null)}>Kembali</Button>
            <Button
              disabled={!preflightResult?.canProceed}
              onClick={() => {
                setDuplicateRiskAcknowledged((preflightResult?.duplicateRisks.length ?? 0) > 0);
                setPreflightResult(null);
                setConfirmOpen(true);
              }}
            >
              {preflightResult?.requiresConfirmation ? "Konfirmasi dan lanjutkan" : "Lanjutkan"}
            </Button>
          </div>
        )}
      >
        <div className="space-y-4 text-sm text-slate-700">
          {preflightResult && (
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-xs">
              <div className="rounded-lg bg-slate-50 p-3"><strong className="block">Total baris</strong>{formatRecipientCount(preflightResult.summary.totalRows)}</div>
              <div className="rounded-lg bg-slate-50 p-3"><strong className="block">Nomor unik</strong>{formatRecipientCount(preflightResult.summary.uniqueNumbers)}</div>
              <div className="rounded-lg bg-emerald-50 p-3 text-emerald-800"><strong className="block">Siap</strong>{formatRecipientCount(preflightResult.summary.validRecipients)}</div>
              <div className="rounded-lg bg-amber-50 p-3 text-amber-800"><strong className="block">Nomor berulang</strong>{formatRecipientCount(preflightResult.summary.repeatedRows)}</div>
              <div className="rounded-lg bg-amber-50 p-3 text-amber-800"><strong className="block">Pesan identik</strong>{formatRecipientCount(preflightResult.summary.identicalRows)}</div>
              <div className="rounded-lg bg-red-50 p-3 text-red-800"><strong className="block">Blocker</strong>{formatRecipientCount(preflightResult.summary.criticalErrors)}</div>
              <div className="rounded-lg bg-blue-50 p-3 text-blue-800"><strong className="block">Estimasi token</strong>{formatRecipientCount(preflightResult.summary.estimatedTokens)} / saldo {formatRecipientCount(preflightResult.summary.balance)}</div>
              <div className="rounded-lg bg-slate-50 p-3"><strong className="block">Template</strong>{preflightResult.summary.templateStatus} · {preflightResult.summary.templateCategory}<span className="block text-[11px] text-slate-500">Sumber: {preflightResult.summary.templateCategorySource}</span></div>
              <div className="rounded-lg bg-slate-50 p-3"><strong className="block">Sender</strong>{preflightResult.summary.senderStatus}</div>
              <div className="rounded-lg bg-slate-50 p-3"><strong className="block">Media</strong>{preflightResult.summary.mediaStatus}</div>
            </div>
          )}
          {(preflightResult?.blockers.length ?? 0) > 0 && (
            <div className="rounded-lg border border-red-200 bg-red-50 p-3 text-xs text-red-800 space-y-1">
              <strong className="block">BLOCKER</strong>
              {preflightResult?.blockers.slice(0, 20).map((item, index) => <div key={`${item.code}-${index}`}>{item.rowNumber ? `Baris #${item.rowNumber}: ` : ""}{item.message}</div>)}
              {(preflightResult?.blockers.length ?? 0) > 20 && <div>Dan {formatRecipientCount(preflightResult!.blockers.length - 20)} blocker lainnya.</div>}
            </div>
          )}
          {(preflightResult?.warnings.length ?? 0) > 0 && (
            <div className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-xs text-amber-900 space-y-1">
              <strong className="block">WARNING</strong>
              {groupedPreflightWarnings.slice(0, 20).map((group, index) => (
                <div key={`${group.message}-${index}`}>
                  {group.rowNumbers.length > 0 && (group.count > 1
                    ? `${formatRecipientCount(group.count)} baris (contoh: ${group.rowNumbers.map((row) => `#${row}`).join(", ")}): `
                    : `Baris #${group.rowNumbers[0]}: `)}
                  {group.message}
                </div>
              ))}
              {groupedPreflightWarnings.length > 20 && (
                <div>Dan {formatRecipientCount(groupedPreflightWarnings.length - 20)} jenis peringatan lainnya.</div>
              )}
            </div>
          )}
          {(preflightResult?.duplicateRisks.length ?? 0) > 0 && (
          <div className="max-h-40 overflow-y-auto rounded-lg border border-amber-200 bg-amber-50 p-3 space-y-2 text-xs text-amber-900">
            <strong>Pesan identik lintas broadcast dalam 24 jam</strong>
            {(preflightResult?.duplicateRisks ?? []).slice(0, 50).map((risk) => (
              <div key={`${risk.rowNumber}-${risk.latestAt}`} className="flex justify-between gap-3">
                <span>Baris #{risk.rowNumber}</span>
                <span className="text-right">
                  {formatRecipientCount(risk.matchCount)} riwayat • {Object.entries(risk.statusCounts).map(([status, count]) => `${status}: ${count}`).join(", ")}
                </span>
              </div>
            ))}
            {(preflightResult?.duplicateRisks.length ?? 0) > 50 && (
              <p>Dan {formatRecipientCount((preflightResult?.duplicateRisks.length ?? 0) - 50)} baris lainnya.</p>
            )}
          </div>
          )}
          <p className="text-xs text-slate-500">
            Warning 24 jam adalah kebijakan internal SIPESA, bukan customer service window WhatsApp. Tidak ada penerima yang dihapus otomatis.
          </p>
        </div>
      </AppModal>

      <AppModal
        open={confirmOpen && !!selectedTemplate}
        title="Konfirmasi Broadcast"
        description="Pastikan data yang akan dikirim sudah benar."
        onClose={() => setConfirmOpen(false)}
        closeDisabled={sending}
        footer={
          <div className="flex justify-end gap-3">
            <Button variant="outline" onClick={() => setConfirmOpen(false)} disabled={sending}>
              Batal
            </Button>
            <Button
              onClick={confirmSendBroadcast}
              disabled={
                sending ||
                senderLoadState !== "loaded" ||
                templateLoadState !== "loaded" ||
                isRecipientLimitExceeded ||
                tokenPrice <= 0 ||
                !hasEnoughTokens
              }
            >
              {sending ? "Memproses..." : scheduleEnabled ? "Ya, Jadwalkan" : "Ya, Kirim Sekarang"}
            </Button>
          </div>
        }
      >
        {selectedTemplate && (
          <div className="space-y-4">
            <div className="rounded-xl bg-slate-50 p-4 space-y-2 text-sm">
              <div className="flex justify-between gap-4">
                <span className="text-slate-500">Template</span>
                <span className="font-medium text-right">{selectedTemplate.name}</span>
              </div>

              <div className="flex justify-between gap-4">
                <span className="text-slate-500">Penerima</span>
                <span className="font-medium">{formatRecipientCount(contacts.length)} kontak</span>
              </div>

              <div className="flex justify-between gap-4">
                <span className="text-slate-500">Token</span>
                <span className="font-medium">{requiredTokens} token</span>
              </div>

              <div className="flex justify-between gap-4">
                <span className="text-slate-500">Estimasi biaya</span>
                <span className="font-medium">
                  {tokenPrice > 0
                    ? `Rp ${estimatedCost.toLocaleString("id-ID")}`
                    : "Harga token belum tersedia"}
                </span>
              </div>

              <div className="flex justify-between gap-4">
                <span className="text-slate-500">Pengiriman</span>
                <span className="font-medium text-right">{scheduleInfoText}</span>
              </div>
            </div>

            {!hasEnoughTokens && contacts.length > 0 && (
              <div className="rounded-xl border border-red-200 bg-red-50 p-3 text-sm text-red-700">
                Token tidak cukup. Tambah {requiredTokens - currentTokens} token lagi.
              </div>
            )}
            {tokenPrice <= 0 && (
              <div className="rounded-xl border border-amber-200 bg-amber-50 p-3 text-sm text-amber-700">
                Harga token belum tersedia. Muat ulang halaman atau hubungi admin.
              </div>
            )}
          </div>
        )}
      </AppModal>

      <AppModal
        open={resultModal.open}
        title={resultModal.title}
        onClose={closeResultModal}
        footer={
          <div className="flex justify-end gap-2">
            {resultModal.broadcastId && (
              <Button
                onClick={() => {
                  const bcId = resultModal.broadcastId;
                  closeResultModal();
                  if (bcId) {
                    window.location.hash = `#/broadcast-detail?broadcastId=${bcId}`;
                  }
                }}
                className="bg-primary text-white"
              >
                Lihat Laporan
              </Button>
            )}
            <Button variant="outline" onClick={closeResultModal}>
              Tutup
            </Button>
          </div>
        }
      >
        <p
          className={`text-sm leading-6 ${resultModal.type === "success"
            ? "text-green-700"
            : resultModal.type === "error"
              ? "text-red-700"
              : "text-slate-600"
            }`}
        >
          {resultModal.message}
        </p>
      </AppModal>

      <AppModal
        open={validationModalOpen}
        title={
          <div className="flex items-center gap-2">
            <ShieldCheck className="w-5 h-5 text-indigo-600" />
            <span>Validasi Nomor Penerima</span>
          </div>
        }
        description={`${formatRecipientCount(validationSummary.total)} baris ditemukan dari data yang akan diimpor.`}
        onClose={closePendingImport}
        maxWidthClassName="max-w-xl"
        footer={
          <div className="flex flex-col-reverse sm:flex-row sm:items-center sm:justify-end gap-2 w-full">
            {validationSummary.hasErrors && (
              <Button
                type="button"
                variant="outline"
                onClick={handleRemoveAllProblematic}
                disabled={isValidatingNumbers}
                className="border-red-200 text-red-700 hover:bg-red-50"
              >
                <Trash2 className="w-4 h-4" />
                Hapus Data Invalid
              </Button>
            )}
            <Button type="button" onClick={handleImportAll} disabled={isValidatingNumbers || pendingImportOverLimit}>
              Import Semua
            </Button>
          </div>
        }
      >
        <div className="space-y-4">
          {pendingImportOverLimit && (
            <div className="rounded-xl border border-red-200 bg-red-50 p-4 text-sm text-red-700">
              {recipientLimitExceededMessage(pendingImport?.contacts.length ?? 0)} Data tidak akan dipotong otomatis.
            </div>
          )}
          <div className={`rounded-xl border p-4 ${validationSummary.hasErrors ? "border-amber-200 bg-amber-50" : "border-emerald-200 bg-emerald-50"}`}>
            <div className="flex items-start gap-3">
              {validationSummary.hasErrors ? (
                <AlertCircle className="w-5 h-5 text-amber-600 shrink-0 mt-0.5" />
              ) : (
                <CheckCircle className="w-5 h-5 text-emerald-600 shrink-0 mt-0.5" />
              )}
              <div className="flex-1 min-w-0">
                <p className="font-bold text-slate-900">
                  {validationSummary.hasErrors
                    ? `${formatRecipientCount(validationSummary.total - validationSummary.validCount)} baris perlu diperiksa`
                    : `Semua ${formatRecipientCount(validationSummary.total)} baris lolos validasi`}
                </p>
                <div className="mt-3 grid grid-cols-2 gap-2 text-xs">
                  <span className="rounded-lg bg-white/70 px-3 py-2 text-slate-700">Total baris: {formatRecipientCount(validationSummary.total)}</span>
                  <span className="rounded-lg bg-white/70 px-3 py-2 text-emerald-700">Nomor unik: {formatRecipientCount(validationSummary.uniqueNumberCount)}</span>
                  <span className="rounded-lg bg-white/70 px-3 py-2 text-amber-700">Nomor berulang: {formatRecipientCount(validationSummary.repeatedCount)}</span>
                  <span className="rounded-lg bg-white/70 px-3 py-2 text-amber-800">Pesan identik: {formatRecipientCount(validationSummary.identicalPayloadCount)}</span>
                  <span className="rounded-lg bg-white/70 px-3 py-2 text-red-700">Tidak valid: {formatRecipientCount(validationSummary.formatInvalidCount + validationSummary.dataMissingCount)}</span>
                  <span className="rounded-lg bg-white/70 px-3 py-2 text-orange-700">Bukan WhatsApp: {formatRecipientCount(validationSummary.waNotFoundCount)}</span>
                </div>
                {validationSummary.repeatedCount > 0 && (
                  <p className="mt-3 text-xs leading-5 text-slate-700">
                    Satu nomor WhatsApp dapat mewakili beberapa siswa. Nomor berulang bukan error dan setiap baris tetap membawa personalisasinya sendiri.
                  </p>
                )}
              </div>
            </div>
          </div>

          <div className="rounded-xl border border-slate-200 bg-slate-50 px-4 py-3 text-xs text-slate-600">
            {isValidatingNumbers ? (
              <span className="flex items-center gap-2"><RefreshCw className="w-3.5 h-3.5 animate-spin" /> Memeriksa status WhatsApp...</span>
            ) : metaChecked ? (
              <span className="text-emerald-700">Pemeriksaan WhatsApp selesai.</span>
            ) : (
              <span>{metaErrorMsg || "Status WhatsApp belum dapat dipastikan."}</span>
            )}
          </div>

          <div className="flex items-center justify-between gap-3">
            <button
              type="button"
              onClick={() => {
                setValidationModalOpen(false);
                setValidationDetailsModalOpen(true);
              }}
              className="inline-flex items-center gap-1.5 text-sm font-semibold text-indigo-700 hover:text-indigo-900 underline"
            >
              <Search className="w-4 h-4" />
              Cek Detail Nomor
            </button>

            <button
              type="button"
              onClick={() => handleValidateWithMeta()}
              disabled={isValidatingNumbers || !selectedNumber}
              className="inline-flex items-center gap-1.5 text-xs font-semibold text-slate-600 hover:text-slate-900 disabled:opacity-50"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${isValidatingNumbers ? "animate-spin" : ""}`} />
              Cek Ulang WhatsApp
            </button>
          </div>
        </div>
      </AppModal>

      <AppModal
        open={validationDetailsModalOpen}
        title="Cek Detail Nomor"
        description="Pilih nomor yang ingin dimasukkan ke daftar penerima. Menutup modal ini akan membatalkan import."
        onClose={closePendingImport}
        maxWidthClassName="max-w-5xl"
        footer={
          <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 w-full">
            <span className={selectedValidationRows.length > MAX_BROADCAST_RECIPIENTS ? "text-sm text-red-700" : "text-sm text-slate-600"}>
              {formatRecipientCount(selectedValidationRows.length)} baris dipilih • maksimal {formatRecipientCount(MAX_BROADCAST_RECIPIENTS)}
            </span>
            <Button
              type="button"
              onClick={handleImportSelected}
              disabled={
                isValidatingNumbers ||
                selectedValidationRows.length === 0 ||
                selectedValidationRows.length > MAX_BROADCAST_RECIPIENTS
              }
            >
              Import
            </Button>
          </div>
        }
      >
        <div className="space-y-4">
          <div className="flex flex-col lg:flex-row gap-3">
            <div className="relative flex-1">
              <Search className="w-4 h-4 absolute left-3 top-2.5 text-slate-400" />
              <Input
                placeholder="Cari nama atau nomor..."
                value={validationSearchQuery}
                onChange={(e) => setValidationSearchQuery(e.target.value)}
                className="pl-9 h-9 text-xs"
              />
            </div>
            <div className="flex items-center gap-1 overflow-x-auto pb-1">
              {([
                ["all", "Semua", validationSummary.total],
                ["valid", "Valid", validationSummary.validCount],
                ["format_invalid", "Format Salah", validationSummary.formatInvalidCount],
                ["wa_not_found", "Bukan WA", validationSummary.waNotFoundCount],
                ["repeated", "Nomor Berulang", validationSummary.repeatedCount],
                ["data_missing", "Data Kurang", validationSummary.dataMissingCount],
              ] as const).map(([value, label, count]) => (
                <button
                  key={value}
                  type="button"
                  onClick={() => setValidationFilterTab(value)}
                  className={`px-3 py-1.5 text-xs font-semibold rounded-lg whitespace-nowrap transition-colors ${validationFilterTab === value ? "bg-slate-900 text-white" : "bg-slate-100 text-slate-600 hover:bg-slate-200"}`}
                >
                  {label} ({formatRecipientCount(count)})
                </button>
              ))}
            </div>
          </div>

          <label className="inline-flex items-center gap-2 text-xs font-semibold text-slate-700 cursor-pointer">
            <input
              type="checkbox"
              checked={allFilteredValidationRowsSelected}
              onChange={toggleAllFilteredValidationRows}
              disabled={filteredValidationList.length === 0}
              className="rounded border-slate-300 text-primary focus:ring-primary"
            />
            Pilih semua hasil filter ({formatRecipientCount(filteredValidationList.length)})
          </label>

          <div className="border border-slate-200 rounded-xl overflow-hidden max-h-[420px] overflow-x-auto overflow-y-auto">
            <table className="w-full text-xs text-left table-fixed min-w-[760px]">
              <thead className="bg-slate-100 text-slate-700 font-semibold sticky top-0 border-b border-slate-200 z-10">
                <tr>
                  <th className="p-2.5 w-12 text-center">Pilih</th>
                  <th className="p-2.5 w-16 text-center">Baris</th>
                  <th className="p-2.5 w-44">Nama</th>
                  <th className="p-2.5 w-36">Nomor Telepon</th>
                  <th className="p-2.5 w-32">Status</th>
                  <th className="p-2.5 w-64">Keterangan</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 bg-white">
                {filteredValidationList.length === 0 ? (
                  <tr><td colSpan={6} className="p-8 text-center text-slate-400 italic">Tidak ada nomor yang sesuai.</td></tr>
                ) : groupedFilteredValidationList.map((item, itemIndex) => {
                  const statusStyles: Record<DetailedNumberValidation["status"], string> = {
                    valid: "bg-emerald-100 text-emerald-800 border-emerald-200",
                    format_invalid: "bg-red-100 text-red-800 border-red-200",
                    wa_not_found: "bg-orange-100 text-orange-800 border-orange-200",
                    repeated: "bg-amber-100 text-amber-800 border-amber-200",
                    data_missing: "bg-purple-100 text-purple-800 border-purple-200",
                  };
                  const statusLabels: Record<DetailedNumberValidation["status"], string> = {
                    valid: "Valid",
                    format_invalid: "Format Salah",
                    wa_not_found: "Bukan WA",
                    repeated: "Nomor Berulang",
                    data_missing: "Data Kurang",
                  };
                  const checked = selectedValidationRows.includes(item.rowNumber);

                  return (
                    <tr
                      key={`${item.rowNumber}-${item.phone}`}
                      className={`hover:bg-slate-50 ${item.isRepeatedNumber && (itemIndex === 0 || groupedFilteredValidationList[itemIndex - 1]?.normalizedPhone !== item.normalizedPhone) ? "border-t-2 border-amber-200" : ""}`}
                    >
                      <td className="p-2.5 text-center">
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() => setSelectedValidationRows((current) => checked
                            ? current.filter((rowNumber) => rowNumber !== item.rowNumber)
                            : [...current, item.rowNumber])}
                          className="rounded border-slate-300 text-primary focus:ring-primary"
                        />
                      </td>
                      <td className="p-2.5 font-semibold text-slate-500 text-center">#{item.rowNumber}</td>
                      <td className="p-2.5 font-medium text-slate-800 truncate" title={item.name}>{item.name}</td>
                      <td className="p-2.5 font-mono text-slate-700">{item.phone || "-"}</td>
                      <td className="p-2.5">
                        <span className={`inline-block px-2.5 py-0.5 rounded-full text-[11px] font-bold border ${statusStyles[item.status]}`}>
                          {statusLabels[item.status]}
                        </span>
                      </td>
                      <td className="p-2.5 text-slate-600 truncate" title={item.statusText}>{item.statusText}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          <Button type="button" variant="outline" size="sm" onClick={handleExportValidationCSV} className="gap-1.5">
            <Download className="w-3.5 h-3.5" />
            Export CSV
          </Button>
        </div>
      </AppModal>

      <AppModal
        open={!!duplicateApproval}
        title="Import nomor berulang?"
        description="Satu nomor dapat mewakili beberapa siswa dan setiap baris akan tetap diproses terpisah."
        onClose={() => setDuplicateApproval(null)}
        footer={(
          <div className="flex justify-end gap-2">
            <Button type="button" variant="outline" onClick={() => setDuplicateApproval(null)}>Kembali</Button>
            <Button
              type="button"
              onClick={() => {
                if (!duplicateApproval) return;
                commitPendingImport(duplicateApproval.contacts, duplicateApproval.message, true);
              }}
            >
              Setujui dan Import Semua
            </Button>
          </div>
        )}
      >
        <div className="space-y-3 text-sm text-slate-600">
          <p>
            Terdapat <strong>{formatRecipientCount(duplicateApproval?.duplicateCount ?? 0)} kemunculan tambahan</strong>:
            {" "}{formatRecipientCount(duplicateApproval?.differentCount ?? 0)} membawa payload berbeda dan {formatRecipientCount(duplicateApproval?.identicalCount ?? 0)} membawa payload identik.
            Baris tidak digabung atau dihapus; nama, nomor baris, urutan, dan data personalisasi tetap dipertahankan.
          </p>
          <div className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-amber-800">
            Token dan biaya Meta dapat dikenakan untuk setiap pesan yang berhasil dikirim, termasuk pesan ke nomor yang sama.
          </div>
        </div>
      </AppModal>

      <BroadcastProgressModal
        open={progressModalOpen}
        broadcastId={activeBroadcastId}
        onClose={() => setProgressModalOpen(false)}
        onComplete={(bcId) => {
          setProgressModalOpen(false);
          openResultModal(
            "success",
            "Broadcast Selesai",
            "Semua pesan telah selesai diteruskan ke Meta. Status Diterima dan Dibaca akan diperbarui hanya setelah webhook resmi Meta diterima.",
            bcId,
          );
          resetImportedContacts();
        }}
      />
    </div>
  );
}
