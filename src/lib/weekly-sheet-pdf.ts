import type jsPDF from 'jspdf';
import type { UserOptions } from 'jspdf-autotable';
import type { Client, Loan, LoanPlan } from '@/lib/types';
import { loadJsPDF } from '@/lib/export-utils';
import { getSaturdayOfWeek, parseEndorsement, parseLocalDate } from '@/lib/utils';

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

export async function loadPdfLogoData(logoUrl?: string): Promise<PdfLogoData | null> {
  if (!logoUrl || typeof window === 'undefined') return null;
  const trimmed = logoUrl.trim();
  if (!trimmed) return null;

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
  } = params;

  const JsPDFCtor = await loadJsPDF();
  const doc = new JsPDFCtor({
    orientation: 'portrait',
    unit: 'pt',
    format: 'letter',
  }) as JsPDFWithAutoTable;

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
  const logoData = showLogo && logoUrl ? await loadPdfLogoData(logoUrl) : null;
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

  for (let p = 1; p <= totalPages; p++) {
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
