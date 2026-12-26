import type jsPDF from 'jspdf';
import type { UserOptions } from 'jspdf-autotable';
import type { Client, Loan, LoanPlan } from '@/lib/types';
import { loadJsPDF } from '@/lib/export-utils';
import { getPaymentCollectionDate, getSaturdayOfWeek, parseEndorsement, parseLocalDate } from '@/lib/utils';

export interface JsPDFWithAutoTable extends jsPDF {
  autoTable: (options: UserOptions) => jsPDF;
  lastAutoTable?: { finalY: number };
}

export interface WeekStatusResult {
  status: 'paid' | 'partial' | 'missed' | 'pending';
  date: Date;
  amountPaid: number;
  isAssumedPaid: boolean;
  isRecovered?: boolean;
  isAdvance?: boolean;
  isAccumulated?: boolean;
}

export interface PdfLogoData {
  dataUrl: string;
  format: 'PNG' | 'JPEG';
  aspectRatio: number;
}

function parsePngDimensions(buf: Buffer): { width: number; height: number } | null {
  if (buf.length < 24) return null;
  if (buf[0] !== 0x89 || buf[1] !== 0x50 || buf[2] !== 0x4e || buf[3] !== 0x47) return null;
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  return width > 0 && height > 0 ? { width, height } : null;
}

function parseJpegDimensions(buf: Buffer): { width: number; height: number } | null {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return null;
  let offset = 2;
  while (offset + 9 < buf.length) {
    if (buf[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    const marker = buf[offset + 1];
    // SOF0..SOF3, SOF5..SOF7, SOF9..SOF11, SOF13..SOF15
    if (
      (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf)
    ) {
      const height = buf.readUInt16BE(offset + 5);
      const width = buf.readUInt16BE(offset + 7);
      return width > 0 && height > 0 ? { width, height } : null;
    }
    if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7)) {
      offset += 2;
      continue;
    }
    const segLen = buf.readUInt16BE(offset + 2);
    if (segLen < 2) return null;
    offset += 2 + segLen;
  }
  return null;
}

async function loadPdfLogoDataNode(trimmed: string): Promise<PdfLogoData | null> {
  try {
    let format: 'PNG' | 'JPEG' | null = null;
    let buf: Buffer | null = null;
    let dataUrl = trimmed;

    const pngDataMatch = trimmed.match(/^data:image\/png;base64,(.+)$/i);
    const jpegDataMatch = trimmed.match(/^data:image\/jpe?g;base64,(.+)$/i);

    if (pngDataMatch) {
      format = 'PNG';
      buf = Buffer.from(pngDataMatch[1], 'base64');
    } else if (jpegDataMatch) {
      format = 'JPEG';
      buf = Buffer.from(jpegDataMatch[1], 'base64');
    } else if (/^https?:\/\//i.test(trimmed)) {
      const res = await fetch(trimmed, { signal: AbortSignal.timeout(5000) });
      if (!res.ok) return null;
      const ab = await res.arrayBuffer();
      buf = Buffer.from(ab);
      if (buf.length >= 4 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
        format = 'PNG';
        dataUrl = `data:image/png;base64,${buf.toString('base64')}`;
      } else if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xd8) {
        format = 'JPEG';
        dataUrl = `data:image/jpeg;base64,${buf.toString('base64')}`;
      }
    }

    if (!format || !buf) return null;
    const dims = format === 'PNG' ? parsePngDimensions(buf) : parseJpegDimensions(buf);
    const aspectRatio = dims ? dims.width / dims.height : 1;
    return { dataUrl, format, aspectRatio };
  } catch {
    return null;
  }
}

export async function loadPdfLogoData(logoUrl?: string): Promise<PdfLogoData | null> {
  if (!logoUrl) return null;
  const trimmed = logoUrl.trim();
  if (!trimmed) return null;
  if (typeof window === 'undefined') {
    return loadPdfLogoDataNode(trimmed);
  }

  return new Promise((resolve) => {
    const img = new Image();
    if (/^https?:\/\//i.test(trimmed)) {
      img.crossOrigin = 'anonymous';
    }
    img.onload = () => {
      try {
        const natW = img.naturalWidth || 1;
        const natH = img.naturalHeight || 1;
        const aspectRatio = natW / natH;

        const isPngDataUrl = /^data:image\/png;base64,/i.test(trimmed);
        const isJpegDataUrl = /^data:image\/jpe?g;base64,/i.test(trimmed);
        if (isPngDataUrl) {
          resolve({ dataUrl: trimmed, format: 'PNG', aspectRatio });
          return;
        }
        if (isJpegDataUrl) {
          resolve({ dataUrl: trimmed, format: 'JPEG', aspectRatio });
          return;
        }

        const maxW = 480;
        const maxH = 240;
        const scale = Math.min(1, maxW / natW, maxH / natH);
        const canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.round(natW * scale));
        canvas.height = Math.max(1, Math.round(natH * scale));
        const ctx = canvas.getContext('2d');
        if (!ctx) {
          resolve(null);
          return;
        }
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        resolve({ dataUrl: canvas.toDataURL('image/png'), format: 'PNG', aspectRatio });
      } catch {
        resolve(null);
      }
    };
    img.onerror = () => resolve(null);
    img.src = trimmed;
  });
}

export function drawPdfLogoFit(
  doc: jsPDF,
  logo: PdfLogoData,
  boxX: number,
  boxY: number,
  maxWidth: number,
  maxHeight: number,
  align: 'left' | 'center' | 'right' = 'center'
): { width: number; height: number } {
  const safeRatio = logo.aspectRatio > 0 ? logo.aspectRatio : 1;
  let drawW = maxWidth;
  let drawH = drawW / safeRatio;
  if (drawH > maxHeight) {
    drawH = maxHeight;
    drawW = drawH * safeRatio;
  }

  let x = boxX;
  if (align === 'center') {
    x = boxX + (maxWidth - drawW) / 2;
  } else if (align === 'right') {
    x = boxX + (maxWidth - drawW);
  }
  const y = boxY + (maxHeight - drawH) / 2;
  doc.addImage(logo.dataUrl, logo.format, x, y, drawW, drawH);
  return { width: drawW, height: drawH };
}

export interface WeeklySheetDesign2Params {
  loans: Loan[];
  loanPlans: LoanPlan[];
  selectedWeek: string;
  plazaName: string;
  localidadName: string;
  promotoraName: string;
  ejecutivoName?: string;
  supervisorName?: string;
  businessName?: string;
  showLogo?: boolean;
  logoUrl?: string;
  totalAmount: number;
  latestVencimientoDate: Date;
  loansWithPenalty: Record<string, boolean>;
  getClient: (clientId: string) => Client | undefined;
  getWeeklyPaymentAmount: (loan: Loan) => number;
  getWeekPaymentStatus: (loan: Loan, weekNumber: number, currentLoanWeek: number) => WeekStatusResult;
  getCurrentLoanWeekNumberForLoan: (loan: Loan) => number;
  isLoanHighlighted?: (loan: Loan) => boolean;
  fileName: string;
  existingDoc?: JsPDFWithAutoTable;
  preloadedLogo?: PdfLogoData | null;
}

function formatDMY4(dateInput: Date | string): string {
  const d = typeof dateInput === 'string' ? parseLocalDate(dateInput) : dateInput;
  const day = String(d.getDate()).padStart(2, '0');
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const year = d.getFullYear();
  return `${day}/${month}/${year}`;
}

function formatNumber2(val: number): string {
  return new Intl.NumberFormat('es-MX', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(val || 0);
}

function formatMoney2(val: number): string {
  return `$${formatNumber2(val)}`;
}

function formatCompactNum(val: number): string {
  const num = Number(val) || 0;
  return Number.isInteger(num) ? String(num) : num.toFixed(2);
}

function formatCompactGuarantee(raw?: string): string {
  if (!raw) return '';
  return raw
    .trim()
    .toUpperCase()
    .replace(/(\S)\s*(\d+\.-)/g, '$1\n$2')
    .split(/\r?\n/)
    .map((line) => line.trim().replace(/[,;]+$/, ''))
    .filter(Boolean)
    .join(', ');
}

/**
 * Generates Diseño 2 of the weekly sale/collection sheet (Letter Portrait / Vertical Clásico).
 */
export async function generateWeeklySheetDesign2PDF(params: WeeklySheetDesign2Params): Promise<void> {
  const doc = await buildWeeklySheetDesign2Doc(params);
  doc.save(params.fileName);
}

export async function buildWeeklySheetDesign2Doc(
  params: WeeklySheetDesign2Params
): Promise<JsPDFWithAutoTable> {
  const {
    loans,
    loanPlans,
    selectedWeek,
    plazaName,
    promotoraName,
    ejecutivoName = '',
    supervisorName = '',
    businessName = 'CREDICONTROL',
    showLogo = false,
    logoUrl,
    totalAmount,
    latestVencimientoDate,
    loansWithPenalty,
    getClient,
    getWeeklyPaymentAmount,
    getWeekPaymentStatus,
    getCurrentLoanWeekNumberForLoan,
    isLoanHighlighted,
    existingDoc,
    preloadedLogo,
  } = params;

  let doc: JsPDFWithAutoTable;
  let startPage = 1;
  if (existingDoc) {
    existingDoc.addPage('letter', 'portrait');
    doc = existingDoc;
    startPage = doc.getNumberOfPages();
  } else {
    const JsPDFCtor = await loadJsPDF();
    doc = new JsPDFCtor({
      orientation: 'portrait',
      unit: 'pt',
      format: 'letter',
    }) as JsPDFWithAutoTable;
  }

  const pageWidth = doc.internal.pageSize.getWidth(); // 612 pt
  const pageHeight = doc.internal.pageSize.getHeight(); // 792 pt
  const margin = 18;
  const usableWidth = pageWidth - margin * 2; // 576 pt

  const groupStartSat = getSaturdayOfWeek(parseLocalDate(selectedWeek));
  const maxBaseTermInSheet = loans.reduce((max, loan) => {
    const plan = loanPlans.find((p) => p.id === loan.loanPlanId);
    return Math.max(max, plan?.termInWeeks || 0);
  }, 14);
  const regularWeekCols = Math.max(14, maxBaseTermInSheet);
  const totalWeekCols = regularWeekCols + 1; // 1..14 + Ext (15 cols)

  const planMap = new Map<string, LoanPlan>(loanPlans.map((p) => [p.id, p]));
  // Header metadata block (page 1 top)
  const logoData =
    preloadedLogo !== undefined
      ? preloadedLogo
      : showLogo && logoUrl
        ? await loadPdfLogoData(logoUrl)
        : null;
  let tableStartY = 82;

  if (logoData) {
    const bandTopY = 22;
    const bandBottomY = 72;
    const dividerColor: [number, number, number] = [203, 213, 225];
    const labelColor: [number, number, number] = [71, 85, 105];

    // Zone 1: Logo on the left
    const logoBoxW = 114;
    drawPdfLogoFit(doc, logoData, margin, bandTopY + 2, logoBoxW, bandBottomY - bandTopY - 4, 'left');

    // Vertical divider 1
    const div1X = margin + logoBoxW + 10;
    doc.setDrawColor(dividerColor[0], dividerColor[1], dividerColor[2]);
    doc.setLineWidth(0.6);
    doc.line(div1X, bandTopY + 2, div1X, bandBottomY - 2);

    // Zone 2: Primary metadata (4 aligned rows)
    const leftLabelX = div1X + 12;
    const leftValueX = leftLabelX + 54;
    const leftValMaxW = 176;
    const rowY = [33, 44.5, 56, 67.5];

    doc.setFontSize(7.2);
    doc.setFont('helvetica', 'bold');
    doc.setTextColor(labelColor[0], labelColor[1], labelColor[2]);
    doc.text('FECHA', leftLabelX, rowY[0]);
    doc.text('EJECUTIVO', leftLabelX, rowY[1]);
    doc.text('SUPERVISOR', leftLabelX, rowY[2]);
    doc.text('GRUPO', leftLabelX, rowY[3]);

    doc.setFontSize(8);
    doc.setFont('helvetica', 'normal');
    doc.setTextColor(0, 0, 0);
    doc.text(formatDMY4(groupStartSat), leftValueX, rowY[0], { maxWidth: leftValMaxW });
    doc.text(ejecutivoName.trim().toUpperCase(), leftValueX, rowY[1], { maxWidth: leftValMaxW });
    doc.text(supervisorName.trim().toUpperCase(), leftValueX, rowY[2], { maxWidth: leftValMaxW });
    doc.setFont('helvetica', 'bold');
    doc.text(promotoraName.trim().toUpperCase(), leftValueX, rowY[3], { maxWidth: leftValMaxW });

    // Vertical divider 2
    const div2X = 398;
    doc.setDrawColor(dividerColor[0], dividerColor[1], dividerColor[2]);
    doc.setLineWidth(0.6);
    doc.line(div2X, bandTopY + 2, div2X, bandBottomY - 2);

    // Zone 3: Summary metadata (3 aligned rows)
    const rightLabelX = div2X + 12;
    const rightValueX = rightLabelX + 48;
    const rightValMaxW = pageWidth - margin - rightValueX;
    const rRowY = [36, 49.5, 63];

    doc.setFontSize(7.2);
    doc.setFont('helvetica', 'bold');
    doc.setTextColor(labelColor[0], labelColor[1], labelColor[2]);
    doc.text('VENCE', rightLabelX, rRowY[0]);
    doc.text('PLAZA', rightLabelX, rRowY[1]);
    doc.text('CANTIDAD', rightLabelX, rRowY[2]);

    doc.setFontSize(8);
    doc.setFont('helvetica', 'normal');
    doc.setTextColor(0, 0, 0);
    doc.text(
      latestVencimientoDate.getTime() > 0 ? formatDMY4(latestVencimientoDate) : 'N/A',
      rightValueX,
      rRowY[0],
      { maxWidth: rightValMaxW }
    );
    doc.text(plazaName.trim().toUpperCase(), rightValueX, rRowY[1], { maxWidth: rightValMaxW });
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(9);
    doc.text(formatMoney2(totalAmount), rightValueX, rRowY[2], { maxWidth: rightValMaxW });

    // Bottom horizontal accent rule closing the header band
    doc.setDrawColor(0, 0, 0);
    doc.setLineWidth(0.9);
    doc.line(margin, bandBottomY + 5, pageWidth - margin, bandBottomY + 5);
    doc.setLineWidth(0.5);
    tableStartY = 86;
  } else {
    const headerTopY = 38;
    const leftLabelX = margin;
    const leftValueX = margin + 56;
    const rightLabelX = 314;
    const rightValueX = 362;

    doc.setTextColor(0, 0, 0);
    doc.setFontSize(8.5);

    doc.setFont('helvetica', 'bold');
    doc.text('Fecha', leftLabelX, headerTopY);
    doc.text('Ejecutivo', leftLabelX, headerTopY + 12);
    doc.text('Supervisor', leftLabelX, headerTopY + 24);
    doc.text('Grupo', leftLabelX, headerTopY + 36);

    doc.setFont('helvetica', 'normal');
    doc.text(formatDMY4(groupStartSat), leftValueX, headerTopY);
    doc.text(ejecutivoName.trim().toUpperCase(), leftValueX, headerTopY + 12, { maxWidth: 230 });
    doc.text(supervisorName.trim().toUpperCase(), leftValueX, headerTopY + 24, { maxWidth: 230 });
    doc.text(promotoraName.trim().toUpperCase(), leftValueX, headerTopY + 36, { maxWidth: 230 });

    doc.setFont('helvetica', 'bold');
    doc.text('Vence', rightLabelX, headerTopY);
    doc.text('Plaza', rightLabelX, headerTopY + 12);
    doc.text('Cantidad', rightLabelX, headerTopY + 24);

    doc.setFont('helvetica', 'normal');
    doc.text(
      latestVencimientoDate.getTime() > 0 ? formatDMY4(latestVencimientoDate) : 'N/A',
      rightValueX,
      headerTopY
    );
    doc.text(plazaName.trim().toUpperCase(), rightValueX, headerTopY + 12, { maxWidth: pageWidth - margin - rightValueX });
    doc.text(formatMoney2(totalAmount), rightValueX, headerTopY + 24);
  }

  // Week header dates & labels
  const weekColumnDates = Array.from({ length: totalWeekCols }, (_, idx) => {
    const wkSat = new Date(
      groupStartSat.getFullYear(),
      groupStartSat.getMonth(),
      groupStartSat.getDate() + (idx + 1) * 7
    );
    return formatDMY4(wkSat);
  });
  const weekColumnLabels = Array.from({ length: totalWeekCols }, (_, idx) =>
    idx < regularWeekCols ? String(idx + 1) : 'Ext'
  );

  // Body rows (includes client & aval guarantees on continuous lines)
  const tableData = loans.map((loan) => {
    const client = getClient(loan.clientId);
    let clientText = '';
    if (client) {
      const guaranteeVal = formatCompactGuarantee(client.guarantee);
      clientText = [
        (client.name || '').trim().toUpperCase(),
        (client.street || '').trim().toUpperCase(),
        (client.neighborhood || '').trim().toUpperCase(),
        (client.phone || '').trim(),
        ...(guaranteeVal ? [`GARANTÍA: ${guaranteeVal}`] : []),
      ]
        .filter(Boolean)
        .join('\n');
    }

    let avalText = '';
    if (client?.endorsement) {
      const parsed = parseEndorsement(client.endorsement);
      const avalGuaranteeVal = formatCompactGuarantee(parsed.guarantees);
      avalText = [
        (parsed.name || '').trim().toUpperCase(),
        (parsed.street || '').trim().toUpperCase(),
        (parsed.neighborhood || '').trim().toUpperCase(),
        (parsed.phone || '').trim(),
        ...(avalGuaranteeVal ? [`GARANTÍA: ${avalGuaranteeVal}`] : []),
      ]
        .filter(Boolean)
        .join('\n');
      if (!avalText) {
        avalText = client.endorsement.trim().toUpperCase();
      }
    }

    return [clientText, '', '', ...Array(totalWeekCols).fill(''), avalText];
  });

  // Column widths within 576 pt: CLIENTE (146) + Prést. (17) + Abona (17) + 15 weeks (250) + AVAL (146)
  const clientColWidth = 146;
  const prestColWidth = 17;
  const abonaColWidth = 17;
  const avalColWidth = 146;
  const weeksTotalWidth = usableWidth - clientColWidth - prestColWidth - abonaColWidth - avalColWidth; // 250 pt
  const weekColWidth = weeksTotalWidth / totalWeekCols; // 16.67 pt

  const headRow: any[] = Array.from({ length: totalWeekCols + 4 }, () => ({ content: '' }));

  const columnStyles: UserOptions['columnStyles'] = {
    0: { cellWidth: clientColWidth, halign: 'center', valign: 'middle', fontSize: 6 },
    1: { cellWidth: prestColWidth, halign: 'center', valign: 'middle' },
    2: { cellWidth: abonaColWidth, halign: 'center', valign: 'middle' },
    [totalWeekCols + 3]: { cellWidth: avalColWidth, halign: 'center', valign: 'middle', fontSize: 6 },
  };
  for (let i = 0; i < totalWeekCols; i++) {
    columnStyles[i + 3] = { cellWidth: weekColWidth, halign: 'center', valign: 'middle' };
  }

  doc.autoTable({
    startY: tableStartY,
    margin: { top: 24, left: margin, right: margin, bottom: 48 },
    head: [headRow],
    body: tableData,
    theme: 'grid',
    styles: {
      lineWidth: 0.5,
      lineColor: [0, 0, 0],
      font: 'helvetica',
      fontSize: 6,
      textColor: [0, 0, 0],
      cellPadding: { top: 3, right: 2.5, bottom: 3, left: 2.5 },
      minCellHeight: 42,
      valign: 'middle',
    },
    headStyles: {
      fillColor: [255, 255, 255],
      textColor: [0, 0, 0],
      lineWidth: 0,
      minCellHeight: 58,
      cellPadding: 0,
    },
    columnStyles,
    didParseCell: (data) => {
      if (data.row.section === 'body' && isLoanHighlighted) {
        const loan = loans[data.row.index];
        if (loan && isLoanHighlighted(loan)) {
          data.cell.styles.fillColor = [254, 243, 199];
        }
      }
    },
    didDrawCell: (data) => {
      if (data.row.section === 'head') {
        const { x, y, width, height } = data.cell;
        const bottomY = y + height;

        doc.setTextColor(0, 0, 0);
        if (data.column.index === 0) {
          doc.setFont('helvetica', 'bold');
          doc.setFontSize(8.5);
          doc.text('CLIENTE', x + 14, bottomY - 5);
        } else if (data.column.index === 1) {
          doc.setFont('helvetica', 'bold');
          doc.setFontSize(7.5);
          const baselineX = x + width / 2 + 7.5 * 0.35;
          doc.text('Prést.', baselineX, bottomY - 5, { angle: 90 });
        } else if (data.column.index === 2) {
          doc.setFont('helvetica', 'bold');
          doc.setFontSize(7.5);
          const baselineX = x + width / 2 + 7.5 * 0.35;
          doc.text('Abona', baselineX, bottomY - 5, { angle: 90 });
        } else if (data.column.index >= 3 && data.column.index < 3 + totalWeekCols) {
          const wkIdx = data.column.index - 3;
          const label = weekColumnLabels[wkIdx];
          const dateStr = weekColumnDates[wkIdx];

          doc.setFont('helvetica', 'bold');
          doc.setFontSize(7.5);
          doc.text(label, x + width / 2, bottomY - 5, { align: 'center' });

          doc.setFont('helvetica', 'normal');
          doc.setFontSize(6.2);
          const dateBaselineX = x + width / 2 + 6.2 * 0.35;
          doc.text(dateStr, dateBaselineX, bottomY - 17, { angle: 90 });
        } else if (data.column.index === totalWeekCols + 3) {
          doc.setFont('helvetica', 'bold');
          doc.setFontSize(8.5);
          doc.text('AVAL', x + 14, bottomY - 5);

          // Single continuous thick black underline under header
          doc.setDrawColor(0, 0, 0);
          doc.setLineWidth(1.5);
          doc.line(margin, bottomY, margin + usableWidth, bottomY);
          doc.setLineWidth(0.5);
        }
        return;
      }

      if (data.row.section !== 'body') return;
      const loan = loans[data.row.index];
      if (!loan) return;

      const { x, y, width, height } = data.cell;
      const weeklyPayment = getWeeklyPaymentAmount(loan);

      if (data.column.index === 1) {
        const prestText = formatNumber2(loan.amount);
        doc.setFont('helvetica', 'normal');
        doc.setFontSize(6.5);
        doc.setTextColor(0, 0, 0);
        const textLen = doc.getTextWidth(prestText);
        const baselineX = x + width / 2 + 6.5 * 0.35;
        const startY = y + height / 2 + textLen / 2;
        doc.text(prestText, baselineX, startY, { angle: 90 });
        return;
      }

      if (data.column.index === 2) {
        const abonaText = formatNumber2(weeklyPayment);
        doc.setFont('helvetica', 'bold');
        doc.setFontSize(6.8);
        doc.setTextColor(0, 0, 0);
        const textLen = doc.getTextWidth(abonaText);
        const baselineX = x + width / 2 + 6.8 * 0.35;
        const startY = y + height / 2 + textLen / 2;
        doc.text(abonaText, baselineX, startY, { angle: 90 });
        return;
      }

      if (data.column.index >= 3 && data.column.index < 3 + totalWeekCols) {
        const weekNumber = data.column.index - 2;
        const loanPlan = planMap.get(loan.loanPlanId);
        const hasPenalty = loansWithPenalty[loan.id] || false;
        const termInWeeks = loanPlan ? loanPlan.termInWeeks + (hasPenalty ? 1 : 0) : 0;
        if (!loanPlan || weekNumber > termInWeeks) return;

        const currentLoanWeek = getCurrentLoanWeekNumberForLoan(loan);
        const status = getWeekPaymentStatus(loan, weekNumber, currentLoanWeek);

        let cellLabel = '';
        let fillRgb: [number, number, number] | null = null;

        if (status.isAdvance) {
          cellLabel = `AD ${formatCompactNum(status.amountPaid)}`;
          fillRgb = [224, 242, 254];
        } else if (status.status === 'paid' && !status.isAssumedPaid) {
          if (status.isRecovered) {
            cellLabel = `R ${formatCompactNum(status.amountPaid)}`;
            fillRgb = [243, 232, 255];
          } else {
            cellLabel = formatNumber2(status.amountPaid);
          }
        } else if (status.status === 'paid' && status.isAssumedPaid) {
          cellLabel = formatNumber2(weeklyPayment);
        } else if (status.status === 'partial' || status.status === 'missed') {
          const fallo = weeklyPayment - status.amountPaid;
          if (fallo > 0) {
            cellLabel = `${status.isRecovered ? 'RP' : 'F'} ${formatCompactNum(fallo)}`;
            fillRgb = status.isRecovered ? [243, 232, 255] : [224, 224, 224];
          }
        }

        if (fillRgb) {
          doc.setFillColor(fillRgb[0], fillRgb[1], fillRgb[2]);
          doc.setDrawColor(0, 0, 0);
          doc.setLineWidth(0.5);
          doc.rect(x, y, width, height, 'FD');
        }

        if (cellLabel) {
          doc.setFont('helvetica', 'normal');
          doc.setFontSize(5.5);
          doc.setTextColor(0, 0, 0);
          const textLen = doc.getTextWidth(cellLabel);
          const baselineX = x + width / 2 + 5.5 * 0.35;
          const startY = y + height / 2 + textLen / 2;
          doc.text(cellLabel, baselineX, startY, { angle: 90 });
        }
      }
    },
  });

  // Footer totals block (borderless, rotated 90° under Prést., Abona and each week column)
  let totalsTopY = (doc.lastAutoTable?.finalY ?? 150) + 6;
  if (totalsTopY + 58 > pageHeight - 38) {
    doc.addPage('letter', 'portrait');
    totalsTopY = 30;
  }

  const totalAbonos = loans.reduce((sum, loan) => sum + getWeeklyPaymentAmount(loan), 0);
  const weeklyCollected = Array.from({ length: totalWeekCols }, (_, idx) => {
    const weekNumber = idx + 1;
    return loans.reduce((sum, loan) => {
      const currentLoanWeek = getCurrentLoanWeekNumberForLoan(loan);
      const st = getWeekPaymentStatus(loan, weekNumber, currentLoanWeek);
      const wp = getWeeklyPaymentAmount(loan);
      if (st.status === 'paid' || st.status === 'partial') {
        if (!st.isAssumedPaid) return sum + st.amountPaid;
      }
      if (st.isAssumedPaid) return sum + wp;
      return sum;
    }, 0);
  });

  doc.setTextColor(0, 0, 0);
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(7.5);
  doc.text('TOT. CLIENTES', margin + 6, totalsTopY + 7);
  const totClientesWidth = doc.getTextWidth('TOT. CLIENTES');
  doc.text(String(loans.length), margin + 6 + totClientesWidth / 2, totalsTopY + 18, { align: 'center' });

  doc.setFontSize(8);
  doc.text('TOTALES', margin + clientColWidth - 5, totalsTopY + 7, { align: 'right' });

  // Total Prést. (rotated 90° below bottom rule)
  const prestTotalStr = formatNumber2(totalAmount);
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(7);
  const prestLen = doc.getTextWidth(prestTotalStr);
  doc.text(
    prestTotalStr,
    margin + clientColWidth + prestColWidth / 2 + 7 * 0.35,
    totalsTopY + 3 + prestLen,
    { angle: 90 }
  );

  // Total Abona (rotated 90° below bottom rule)
  const abonaTotalStr = formatNumber2(totalAbonos);
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(7);
  const abonaLen = doc.getTextWidth(abonaTotalStr);
  doc.text(
    abonaTotalStr,
    margin + clientColWidth + prestColWidth + abonaColWidth / 2 + 7 * 0.35,
    totalsTopY + 3 + abonaLen,
    { angle: 90 }
  );

  // Weekly cobrado totals (rotated 90° below each week column)
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(6.5);
  const weeksStartX = margin + clientColWidth + prestColWidth + abonaColWidth;
  for (let i = 0; i < totalWeekCols; i++) {
    const valStr = formatNumber2(weeklyCollected[i] || 0);
    const valLen = doc.getTextWidth(valStr);
    const colX = weeksStartX + i * weekColWidth;
    doc.text(
      valStr,
      colX + weekColWidth / 2 + 6.5 * 0.35,
      totalsTopY + 3 + valLen,
      { angle: 90 }
    );
  }

  // Bottom footer horizontal rule + brand text across all pages
  const totalPages = doc.getNumberOfPages();
  const footerLineY = pageHeight - 36;
  const footerTextY = pageHeight - 24;
  const footerLabel = `© ${new Date().getFullYear()} ${businessName.trim().toUpperCase() || 'CREDICONTROL'}`;

  for (let p = startPage; p <= totalPages; p++) {
    doc.setPage(p);
    doc.setDrawColor(0, 0, 0);
    doc.setLineWidth(0.75);
    doc.line(margin, footerLineY, pageWidth - margin, footerLineY);
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(6.5);
    doc.setTextColor(0, 0, 0);
    doc.text(footerLabel, margin, footerTextY);
  }

  return doc;
}

export interface WeeklySheetDesign1Params {
  loans: Loan[];
  loanPlans: LoanPlan[];
  selectedWeek: string;
  activePlazaWeekDate: Date;
  plazaName: string;
  localidadName: string;
  promotoraName: string;
  showLogo?: boolean;
  logoUrl?: string;
  totalAmount: number;
  latestVencimientoDate: Date;
  loansWithPenalty: Record<string, boolean>;
  getClient: (clientId: string) => Client | undefined;
  getWeeklyPaymentAmount: (loan: Loan) => number;
  getWeekPaymentStatus: (loan: Loan, weekNumber: number, currentLoanWeek: number) => WeekStatusResult;
  getCurrentLoanWeekNumberForLoan: (loan: Loan) => number;
  isLoanHighlighted?: (loan: Loan) => boolean;
  existingDoc?: JsPDFWithAutoTable;
  preloadedLogo?: PdfLogoData | null;
}

function formatCurrencyMXN(amount: number): string {
  return new Intl.NumberFormat('es-MX', {
    style: 'currency',
    currency: 'MXN',
  }).format(amount);
}

function formatCurrencySimpleMXN(amount: number): string {
  return new Intl.NumberFormat('es-MX', {
    style: 'currency',
    currency: 'MXN',
    minimumFractionDigits: 0,
    maximumFractionDigits: 0,
  }).format(amount);
}

function formatCurrencySimplePDFVal(amount: number): string {
  return new Intl.NumberFormat('es-MX', {
    style: 'decimal',
    minimumFractionDigits: 0,
    maximumFractionDigits: 0,
  }).format(amount);
}

function formatDateDMY2(dateString: string): string {
  const date = parseLocalDate(dateString);
  return date.toLocaleDateString('es-MX', { day: '2-digit', month: '2-digit', year: '2-digit' });
}

/**
 * Shared week payment status calculation matching LoansClientPage (used by MCP PDF generator).
 */
export function computeWeekPaymentStatus(params: {
  loan: Loan;
  loanPlans: LoanPlan[];
  loansWithPenalty: Record<string, boolean>;
  weeklyPaymentAmount: number;
  activePlazaWeekDate: Date;
  weekNumber: number;
  currentLoanWeek: number;
}): WeekStatusResult {
  const { loan, loanPlans, loansWithPenalty, weeklyPaymentAmount, activePlazaWeekDate, weekNumber, currentLoanWeek } = params;
  const loanPlan = loanPlans.find((p) => p.id === loan.loanPlanId);
  if (!loanPlan) return { status: 'pending', date: new Date(), amountPaid: 0, isAssumedPaid: false };

  const loanStartDate = parseLocalDate(loan.startDate);
  const weekDate = new Date(loanStartDate);
  weekDate.setDate(weekDate.getDate() + weekNumber * 7);
  const targetWeekSat = getSaturdayOfWeek(weekDate).getTime();

  const hasPenalty = loansWithPenalty[loan.id] || false;
  const termInWeeks = loanPlan.termInWeeks + (hasPenalty ? 1 : 0);

  const paymentForWeek = loan.payments?.find((p) => p.weekNumber === weekNumber);

  if (paymentForWeek && paymentForWeek.isReverted) {
    return { status: 'pending', date: weekDate, amountPaid: 0, isAssumedPaid: false, isRecovered: false };
  }

  if (paymentForWeek) {
    const totalPaidForWeek = paymentForWeek.amount;
    const pCollectionDate = getPaymentCollectionDate(paymentForWeek);
    const regTime = pCollectionDate ? getSaturdayOfWeek(pCollectionDate).getTime() : targetWeekSat;
    const isAdvance = Boolean(
      paymentForWeek.isAdvance ||
      paymentForWeek.paymentType === 'adelanto_entrante' ||
      regTime < targetWeekSat ||
      (weekNumber > currentLoanWeek && totalPaidForWeek > 0)
    );
    const isAccumulated = paymentForWeek.isAccumulated || false;
    const isAssumed = paymentForWeek.paymentType === 'assumed';

    if (isAssumed) {
      return {
        status: 'paid',
        date: weekDate,
        amountPaid: totalPaidForWeek > 0 ? totalPaidForWeek : weeklyPaymentAmount,
        isAssumedPaid: true,
        isRecovered: false,
        isAdvance: false,
        isAccumulated,
      };
    }

    if (totalPaidForWeek >= weeklyPaymentAmount) {
      return {
        status: 'paid',
        date: weekDate,
        amountPaid: totalPaidForWeek,
        isAssumedPaid: false,
        isRecovered: paymentForWeek.isRecovered,
        isAdvance,
        isAccumulated,
      };
    } else if (totalPaidForWeek > 0) {
      return {
        status: 'partial',
        date: weekDate,
        amountPaid: totalPaidForWeek,
        isAssumedPaid: false,
        isRecovered: paymentForWeek.isRecovered,
        isAdvance,
        isAccumulated,
      };
    } else {
      return {
        status: 'missed',
        date: weekDate,
        amountPaid: 0,
        isAssumedPaid: false,
        isRecovered: paymentForWeek.isRecovered,
        isAdvance,
        isAccumulated,
      };
    }
  }

  if (loan.status === 'Condonado') {
    return { status: 'pending', date: weekDate, amountPaid: 0, isAssumedPaid: false, isRecovered: false };
  }

  if ((loan.status === 'Paid Off' || loan.status === 'Pagado desde CV') && weekNumber <= termInWeeks) {
    const existingPayment = loan.payments?.find((p) => p.weekNumber === weekNumber);
    const pCollectionDate = getPaymentCollectionDate(existingPayment);
    const regTime = pCollectionDate ? getSaturdayOfWeek(pCollectionDate).getTime() : targetWeekSat;
    const isAdvance = existingPayment
      ? Boolean(
          existingPayment.isAdvance ||
          existingPayment.paymentType === 'adelanto_entrante' ||
          regTime < targetWeekSat ||
          weekNumber > currentLoanWeek
        )
      : weekNumber > currentLoanWeek;
    return {
      status: 'paid',
      date: weekDate,
      amountPaid: existingPayment?.amount ?? weeklyPaymentAmount,
      isAssumedPaid: false,
      isRecovered: existingPayment?.isRecovered ?? false,
      isAdvance,
      isAccumulated: true,
    };
  }

  const isFuture = activePlazaWeekDate < weekDate;
  if (isFuture) {
    return { status: 'pending', date: weekDate, amountPaid: 0, isAssumedPaid: false };
  }

  if (weekNumber < currentLoanWeek) {
    return { status: 'paid', date: weekDate, amountPaid: 0, isAssumedPaid: true };
  }

  return { status: 'pending', date: weekDate, amountPaid: 0, isAssumedPaid: false };
}

/**
 * Generates Diseño 1 of the weekly sale/collection sheet (Letter Landscape).
 * Reused verbatim by LoansClientPage and the MCP hoja_venta_pdf tool.
 */
export async function buildWeeklySheetDesign1Doc(
  params: WeeklySheetDesign1Params
): Promise<JsPDFWithAutoTable> {
  const {
    loans: filteredLoans,
    loanPlans,
    selectedWeek,
    plazaName,
    localidadName,
    promotoraName,
    showLogo = false,
    logoUrl = '',
    totalAmount,
    latestVencimientoDate,
    loansWithPenalty,
    getClient,
    getWeeklyPaymentAmount,
    getWeekPaymentStatus,
    getCurrentLoanWeekNumberForLoan,
    isLoanHighlighted = () => false,
    existingDoc,
    preloadedLogo,
  } = params;

  const groupStartDate = parseLocalDate(selectedWeek);
  let doc: JsPDFWithAutoTable;
  if (existingDoc) {
    existingDoc.addPage('letter', 'landscape');
    doc = existingDoc;
  } else {
    const JsPDFCtor = await loadJsPDF();
    doc = new JsPDFCtor({ orientation: 'landscape', unit: 'pt', format: 'letter' }) as JsPDFWithAutoTable;
  }
  const pageWidth = doc.internal.pageSize.getWidth();
  const topMargin = 60;
  const margin = 30;
  const maxWeeksToShow = 15;

  const pdfLogoData =
    preloadedLogo !== undefined
      ? preloadedLogo
      : showLogo && logoUrl
        ? await loadPdfLogoData(logoUrl)
        : null;
  if (pdfLogoData) {
    const bandTopY = 44;
    const bandBottomY = 102;
    const logoBoxW = 148;
    const div1X = margin + logoBoxW + 12;
    const div2X = 520;

    drawPdfLogoFit(doc, pdfLogoData, margin, bandTopY + 3, logoBoxW, bandBottomY - bandTopY - 6, 'left');

    doc.setDrawColor(203, 213, 225);
    doc.setLineWidth(0.6);
    doc.line(div1X, bandTopY + 2, div1X, bandBottomY - 2);
    doc.line(div2X, bandTopY + 2, div2X, bandBottomY - 2);

    const leftLabelX = div1X + 14;
    const leftValueX = leftLabelX + 60;
    const leftValMaxW = div2X - leftValueX - 10;
    const lRowY = [56, 69.5, 83, 96.5];

    doc.setFontSize(7.5);
    doc.setFont('helvetica', 'bold');
    doc.setTextColor(71, 85, 105);
    doc.text('FECHA', leftLabelX, lRowY[0]);
    doc.text('PROMOTORA', leftLabelX, lRowY[1]);
    doc.text('LOCALIDAD', leftLabelX, lRowY[2]);
    doc.text('PLAZA', leftLabelX, lRowY[3]);

    doc.setFontSize(8.2);
    doc.setFont('helvetica', 'normal');
    doc.setTextColor(0, 0, 0);
    doc.text(formatDateDMY2(groupStartDate.toISOString()), leftValueX, lRowY[0], { maxWidth: leftValMaxW });
    doc.setFont('helvetica', 'bold');
    doc.text(promotoraName.toUpperCase(), leftValueX, lRowY[1], { maxWidth: leftValMaxW });
    doc.setFont('helvetica', 'normal');
    doc.text(localidadName.toUpperCase(), leftValueX, lRowY[2], { maxWidth: leftValMaxW });
    doc.text(plazaName.toUpperCase(), leftValueX, lRowY[3], { maxWidth: leftValMaxW });

    const rightLabelX = div2X + 14;
    const rightValueX = rightLabelX + 54;
    const rightValMaxW = pageWidth - margin - rightValueX;
    const rRowY = [60, 74.5, 89];

    doc.setFontSize(7.5);
    doc.setFont('helvetica', 'bold');
    doc.setTextColor(71, 85, 105);
    doc.text('VENCE', rightLabelX, rRowY[0]);
    doc.text('PLAZA', rightLabelX, rRowY[1]);
    doc.text('CANTIDAD', rightLabelX, rRowY[2]);

    doc.setFontSize(8.2);
    doc.setFont('helvetica', 'normal');
    doc.setTextColor(0, 0, 0);
    doc.text(
      latestVencimientoDate > new Date(0) ? formatDateDMY2(latestVencimientoDate.toISOString()) : 'N/A',
      rightValueX,
      rRowY[0],
      { maxWidth: rightValMaxW }
    );
    doc.text(plazaName.toUpperCase(), rightValueX, rRowY[1], { maxWidth: rightValMaxW });
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(9.5);
    doc.text(formatCurrencyMXN(totalAmount), rightValueX, rRowY[2], { maxWidth: rightValMaxW });

    doc.setDrawColor(0, 0, 0);
    doc.setLineWidth(0.9);
    doc.line(margin, bandBottomY + 6, pageWidth - margin, bandBottomY + 6);
    doc.setLineWidth(0.5);
  } else {
    doc.setFontSize(8);
    doc.setFont('helvetica', 'bold');
    doc.text('Fecha', margin, topMargin + 10);
    doc.text('Promotora', margin, topMargin + 22);
    doc.text('Localidad', margin, topMargin + 34);
    doc.text('Plaza', margin, topMargin + 46);

    doc.setFont('helvetica', 'normal');
    doc.text(formatDateDMY2(groupStartDate.toISOString()), margin + 50, topMargin + 10);
    doc.text(promotoraName.toUpperCase(), margin + 50, topMargin + 22);
    doc.text(localidadName.toUpperCase(), margin + 50, topMargin + 34);
    doc.text(plazaName.toUpperCase(), margin + 50, topMargin + 46);

    const rightColumnX = pageWidth - margin - 100;
    doc.setFont('helvetica', 'bold');
    doc.text('Vence', rightColumnX, topMargin + 10);
    doc.text('Plaza', rightColumnX, topMargin + 22);
    doc.text('Cantidad', rightColumnX, topMargin + 34);

    doc.setFont('helvetica', 'normal');
    doc.text(
      latestVencimientoDate > new Date(0) ? formatDateDMY2(latestVencimientoDate.toISOString()) : 'N/A',
      rightColumnX + 50,
      topMargin + 10
    );
    doc.text(plazaName.toUpperCase(), rightColumnX + 50, topMargin + 22);
    doc.text(formatCurrencyMXN(totalAmount), rightColumnX + 50, topMargin + 34);
  }

  const weekDatesHeader = Array.from({ length: maxWeeksToShow }).map((_, i) => {
    const weekNumber = i + 1;
    const satStart = getSaturdayOfWeek(new Date(selectedWeek));
    const firstPaymentSaturday = new Date(satStart);
    firstPaymentSaturday.setUTCDate(satStart.getUTCDate() + 7);
    const headerDate = new Date(firstPaymentSaturday);
    headerDate.setUTCDate(firstPaymentSaturday.getUTCDate() + (weekNumber - 1) * 7);

    const day = String(headerDate.getUTCDate()).padStart(2, '0');
    const month = String(headerDate.getUTCMonth() + 1).padStart(2, '0');
    const year = headerDate.getUTCFullYear().toString().slice(-2);

    return `${day}\n${month}\n${year}`;
  });

  const tableHeaders: any[] = [
    [
      { content: '', colSpan: 3, styles: { fillColor: [220, 220, 220] } },
      ...Array.from({ length: maxWeeksToShow }).map((_, i) => ({
        content: `S${i + 1}`,
        styles: { halign: 'center', valign: 'middle', fontSize: 9, minCellHeight: 20 },
      })),
      { content: '', colSpan: 1, styles: { fillColor: [220, 220, 220] } },
    ],
    [
      { content: 'CLIENTE', styles: { valign: 'middle', halign: 'center', fontSize: 8 } },
      { content: 'P\nR\nE\nS\nT\n.', styles: { valign: 'middle', halign: 'center', fontSize: 7, fontStyle: 'bold' } },
      { content: 'A\nB\nO\nN\nA', styles: { valign: 'middle', halign: 'center', fontSize: 7, fontStyle: 'bold' } },
      ...weekDatesHeader.map((dateStr) => ({
        content: dateStr,
        styles: { minCellHeight: 50, halign: 'center', valign: 'middle', fontSize: 7, textColor: [0, 0, 0] },
      })),
      { content: 'AVAL', styles: { valign: 'middle', halign: 'center', fontSize: 8 } },
    ],
  ];

  const tableData = filteredLoans.map((loan) => {
    const client = getClient(loan.clientId);
    let clientText = '';
    if (client) {
      const guaranteeStr = client.guarantee ? `\nGARANTÍA: ${client.guarantee.toUpperCase()}` : '';
      clientText = `${client.name.toUpperCase()}\n${client.street || ''}, ${client.neighborhood || ''}\n${client.phone || ''}${guaranteeStr}`;
    }

    let avalText = '';
    if (client?.endorsement) {
      const match = client.endorsement.match(/(.*) \((.*)\)/);
      if (match) {
        avalText = `${match[1].toUpperCase()}\n${match[2]}`;
      } else {
        avalText = client.endorsement.toUpperCase();
      }
    }

    return [
      clientText,
      { content: formatCurrencySimpleMXN(loan.amount), styles: { fontSize: 6.5, textColor: [0, 0, 0] } },
      { content: formatCurrencySimpleMXN(getWeeklyPaymentAmount(loan)), styles: { fontSize: 6.5, fontStyle: 'bold', textColor: [0, 0, 0] } },
      ...Array(maxWeeksToShow).fill(''),
      avalText,
    ];
  });

  const weeklyFailuresPDF = Array.from({ length: maxWeeksToShow }).map((_, i) => {
    const weekNumber = i + 1;
    return filteredLoans.reduce((total, loan) => {
      const weeklyPayment = getWeeklyPaymentAmount(loan);
      const paymentForWeek = loan.payments.find((p) => p.weekNumber === weekNumber);
      if (paymentForWeek && !paymentForWeek.isReverted && paymentForWeek.amount < weeklyPayment) {
        return total + (weeklyPayment - paymentForWeek.amount);
      }
      return total;
    }, 0);
  });

  const weeklyCollectedPDF = Array.from({ length: maxWeeksToShow }).map((_, i) => {
    const weekNumber = i + 1;
    return filteredLoans.reduce((total, loan) => {
      const currentLoanWeek = getCurrentLoanWeekNumberForLoan(loan);
      const weekStatus = getWeekPaymentStatus(loan, weekNumber, currentLoanWeek);
      const weeklyPayment = getWeeklyPaymentAmount(loan);

      if (weekStatus.status === 'paid' || weekStatus.status === 'partial') {
        if (!weekStatus.isAssumedPaid) {
          return total + weekStatus.amountPaid;
        }
      }
      if (weekStatus.isAssumedPaid) {
        return total + weeklyPayment;
      }
      return total;
    }, 0);
  });

  const totalAbonos = filteredLoans.reduce((sum, loan) => sum + getWeeklyPaymentAmount(loan), 0);

  const footerRow1: any[] = [
    { content: `TOT. CLIENTES: ${filteredLoans.length}`, styles: { fontStyle: 'bold' as const, halign: 'right' } },
    { content: '', styles: {} },
    { content: `TOTALES: ${formatCurrencySimpleMXN(totalAbonos)}`, styles: { fontStyle: 'bold' as const, halign: 'right' } },
  ];
  const footerRow2: any[] = [{ content: 'FALLA', colSpan: 3, styles: { halign: 'right', fontStyle: 'bold' as const, fillColor: '#e0e0e0' } }];
  const footerRow3: any[] = [{ content: 'COBRADO', colSpan: 3, styles: { halign: 'right', fontStyle: 'bold' as const } }];

  Array.from({ length: maxWeeksToShow }).forEach((_, i) => {
    const weeklyTotal = filteredLoans.reduce((total, loan) => {
      if (loan.status === 'Condonado') return total;
      const loanPlan = loanPlans.find((p) => p.id === loan.loanPlanId);
      if (loanPlan && i + 1 <= loanPlan.termInWeeks + (loansWithPenalty[loan.id] ? 1 : 0)) {
        return total + getWeeklyPaymentAmount(loan);
      }
      return total;
    }, 0);
    footerRow1.push({
      content: weeklyTotal > 0 ? formatCurrencySimpleMXN(weeklyTotal) : '',
      styles: {
        fontStyle: 'bold' as const,
        halign: 'center',
        fontSize: 5.8,
        cellPadding: { top: 4, right: 1, bottom: 4, left: 1 },
      },
    });
    footerRow2.push({
      content: weeklyFailuresPDF[i] > 0 ? formatCurrencySimplePDFVal(weeklyFailuresPDF[i]) : '',
      styles: {
        fontStyle: 'bold' as const,
        halign: 'center',
        fillColor: '#e0e0e0',
        fontSize: 5.8,
        cellPadding: { top: 4, right: 1, bottom: 4, left: 1 },
      },
    });
    footerRow3.push({
      content: weeklyCollectedPDF[i] > 0 ? formatCurrencySimplePDFVal(weeklyCollectedPDF[i]) : '',
      styles: {
        fontStyle: 'bold' as const,
        halign: 'center',
        fontSize: 5.8,
        cellPadding: { top: 4, right: 1, bottom: 4, left: 1 },
      },
    });
  });
  footerRow1.push({ content: '', styles: { fontStyle: 'bold' as const, halign: 'right' } });
  footerRow2.push({ content: '', colSpan: 1 });
  footerRow3.push({ content: '', colSpan: 1 });

  const footerRows = [footerRow1, footerRow2, footerRow3];

  const clientColWidth = 142;
  const prestamoColWidth = 32;
  const abonaColWidth = 28;
  const avalColWidth = 143;
  const availableWidth = pageWidth - margin * 2 - clientColWidth - prestamoColWidth - abonaColWidth - avalColWidth;
  const weekColumnWidth = availableWidth / maxWeeksToShow;

  doc.autoTable({
    startY: topMargin + 60,
    head: tableHeaders,
    body: tableData,
    foot: footerRows,
    theme: 'grid',
    margin: { left: margin, right: margin },
    styles: {
      lineWidth: 0.5,
      lineColor: [0, 0, 0],
      fontSize: 6.5,
      cellPadding: { top: 4, right: 4, bottom: 4, left: 4 },
      valign: 'middle',
    },
    headStyles: {
      fillColor: [220, 220, 220],
      textColor: [0, 0, 0],
      fontStyle: 'bold',
      halign: 'center',
      valign: 'middle',
    },
    footStyles: {
      fillColor: [220, 220, 220],
      textColor: [0, 0, 0],
      fontStyle: 'bold',
      valign: 'middle',
      fontSize: 6.5,
    },
    columnStyles: {
      0: { cellWidth: clientColWidth, fontSize: 6.5 },
      1: { cellWidth: prestamoColWidth, halign: 'right', fontSize: 6.5 },
      2: { cellWidth: abonaColWidth, fontSize: 8, halign: 'center' },
      ...Object.fromEntries(
        Array.from({ length: maxWeeksToShow }).map((_, i) => [
          i + 3,
          { cellWidth: weekColumnWidth, halign: 'center', fontSize: 5.5, noWrap: true, cellPadding: { top: 4, right: 1, bottom: 4, left: 1 } },
        ])
      ),
      [maxWeeksToShow + 3]: { cellWidth: avalColWidth, fontSize: 6.5 },
    },
    didParseCell: (data) => {
      if (data.row.section === 'body') {
        const loan = filteredLoans[data.row.index];
        if (loan && isLoanHighlighted(loan)) {
          data.cell.styles.fillColor = [254, 243, 199];
        }
      }
    },
    didDrawCell: (data) => {
      const loan = filteredLoans[data.row.index];
      if (!loan || data.row.section !== 'body') return;

      const currentWeekForLoan = getCurrentLoanWeekNumberForLoan(loan);

      if (data.column.index >= 3 && data.column.index < 3 + maxWeeksToShow) {
        const loanPlan = loanPlans.find((p) => p.id === loan.loanPlanId);
        const weekNumber = data.column.index - 2;
        const hasPenalty = loansWithPenalty[loan.id] || false;
        const termInWeeks = loanPlan ? loanPlan.termInWeeks + (hasPenalty ? 1 : 0) : 0;

        if (!loanPlan || weekNumber > termInWeeks) return;

        const weeklyPayment = getWeeklyPaymentAmount(loan);
        const status = getWeekPaymentStatus(loan, weekNumber, currentWeekForLoan);

        let text = '';
        let subtext = '';
        if (status.isAdvance) {
          text = 'Adelanto';
          subtext = formatCurrencySimplePDFVal(status.amountPaid);
          doc.setFillColor(224, 242, 254);
          doc.rect(data.cell.x, data.cell.y, data.cell.width, data.cell.height, 'F');
        } else if (status.status === 'paid' && !status.isAssumedPaid) {
          text = status.isRecovered ? 'Recuperado' : 'Abono';
          subtext = formatCurrencySimplePDFVal(status.amountPaid);
          if (status.isRecovered) {
            doc.setFillColor(243, 232, 255);
            doc.rect(data.cell.x, data.cell.y, data.cell.width, data.cell.height, 'F');
          }
        } else if (status.status === 'paid' && status.isAssumedPaid) {
          text = 'Abono';
          subtext = formatCurrencySimplePDFVal(weeklyPayment);
        } else if (status.status === 'partial' || status.status === 'missed') {
          const fallo = weeklyPayment - status.amountPaid;
          if (fallo > 0) {
            text = status.isRecovered ? 'Recup. Parcial' : 'Falla';
            subtext = formatCurrencySimplePDFVal(fallo);
            if (status.isRecovered) {
              doc.setFillColor(243, 232, 255);
              doc.rect(data.cell.x, data.cell.y, data.cell.width, data.cell.height, 'F');
            } else {
              doc.setFillColor(224, 224, 224);
              doc.rect(data.cell.x, data.cell.y, data.cell.width, data.cell.height, 'F');
            }
          }
        }

        if (text) {
          const centerX = data.cell.x + data.cell.width / 2;
          const centerY = data.cell.y + data.cell.height / 2;
          doc.setFontSize(5);
          doc.setTextColor(0, 0, 0);
          doc.text(text, centerX, centerY - 2, { align: 'center' });
          if (subtext) {
            doc.setFontSize(6);
            doc.text(subtext, centerX, centerY + 5, { align: 'center' });
          }
        }
      }
    },
  });

  return doc;
}
