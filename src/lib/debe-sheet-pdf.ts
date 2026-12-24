import { loadJsPDF } from '@/lib/export-utils';
import { drawPdfLogoFit, loadPdfLogoData, type JsPDFWithAutoTable } from '@/lib/weekly-sheet-pdf';

export interface DebeConsolidatedPdfRow {
  promotoraName: string;
  comicionPercent?: number;
  supervisionPercent?: number;
  debeEntregar: number;
  falla: number;
  efectivo: number;
  recuperado: number;
  total: number;
  diferencia: number;
  venta: number;
  comicion: number;
  supervision?: number;
  adelEnt?: number;
  adelSal?: number;
  semExt?: number;
}

export interface DebeConsolidatedPdfTotals {
  debeEntregar: number;
  falla: number;
  efectivo: number;
  recuperado: number;
  total: number;
  diferencia: number;
  percentFalla: number;
  venta: number;
  comicion: number;
  supervision: number;
  adelEnt: number;
  adelSal: number;
  semExt?: number;
}

export interface DebeConsolidatedPdfParams {
  rows: DebeConsolidatedPdfRow[];
  totals: DebeConsolidatedPdfTotals;
  plazaName: string;
  localidadName: string;
  selectedWeek: string;
  businessName?: string;
  showLogo?: boolean;
  logoUrl?: string;
}

function formatDateStr(dateString: string): string {
  if (!dateString) return '';
  const date = new Date(`${dateString.slice(0, 10)}T00:00:00`);
  return date.toLocaleDateString('es-MX', { day: '2-digit', month: '2-digit', year: '2-digit' });
}

function formatCurrency(amount: number): string {
  return new Intl.NumberFormat('es-MX', {
    style: 'currency',
    currency: 'MXN',
    minimumFractionDigits: 0,
    maximumFractionDigits: 0,
  }).format(amount || 0);
}

/**
 * Generates the official "REPORTE CONSOLIDADO DE DEBES" PDF (Letter Landscape).
 * Reused verbatim by DebesClientPage and the MCP hoja_venta_pdf tool (tipo="debe").
 */
export async function buildDebeConsolidatedDoc(
  params: DebeConsolidatedPdfParams
): Promise<JsPDFWithAutoTable> {
  const {
    rows,
    totals,
    plazaName,
    localidadName,
    selectedWeek,
    showLogo = false,
    logoUrl = '',
  } = params;
  const businessName = (params.businessName || 'CREDICONTROL').trim().toUpperCase();

  const JsPDFCtor = await loadJsPDF();
  const doc = new JsPDFCtor({ orientation: 'landscape', unit: 'pt', format: 'letter' }) as JsPDFWithAutoTable;
  const pageWidth = doc.internal.pageSize.getWidth();
  const margin = 30;
  const topMargin = 50;

  const pdfLogoData = showLogo && logoUrl ? await loadPdfLogoData(logoUrl) : null;

  const tableHeaders = [[
    'GRUPO',
    '% COM',
    '% SUP',
    'DEBE ENTREGAR',
    'FALLA',
    'EFECTIVO',
    'RECUPERADO',
    'TOTAL A ENTREGAR',
    'DIFERENCIA',
    '% FALLA',
    'VENTA',
    'COMISIÓN',
    'SUPERVISIÓN',
    'ADEL. ENT',
    'ADEL. SAL',
    'SEM EXT.',
  ]];

  const pdfDataRows = rows.map((r) => [
    r.promotoraName.toUpperCase(),
    `${r.comicionPercent || 0}%`,
    `${r.supervisionPercent || 0}%`,
    formatCurrency(r.debeEntregar),
    formatCurrency(r.falla),
    formatCurrency(r.efectivo),
    formatCurrency(r.recuperado),
    formatCurrency(r.total),
    formatCurrency(r.diferencia),
    `${r.debeEntregar > 0 ? ((r.falla / r.debeEntregar) * 100).toFixed(1) : '0.0'}%`,
    formatCurrency(r.venta),
    formatCurrency(r.comicion),
    formatCurrency(r.supervision || 0),
    formatCurrency(r.adelEnt || 0),
    formatCurrency(r.adelSal || 0),
    formatCurrency(r.semExt || 0),
  ]);

  pdfDataRows.push([
    'TOTAL GENERAL',
    '-',
    '-',
    formatCurrency(totals.debeEntregar),
    formatCurrency(totals.falla),
    formatCurrency(totals.efectivo),
    formatCurrency(totals.recuperado),
    formatCurrency(totals.total),
    formatCurrency(totals.diferencia),
    `${totals.percentFalla.toFixed(1)}%`,
    formatCurrency(totals.venta),
    formatCurrency(totals.comicion),
    formatCurrency(totals.supervision),
    formatCurrency(totals.adelEnt),
    formatCurrency(totals.adelSal),
    formatCurrency(totals.semExt || 0),
  ]);

  if (pdfLogoData) {
    // --- REDISEÑO MODERNO MONOCROMÁTICO (OPTIMIZADO PARA IMPRESIÓN B/N) ---
    const modernMargin = 24;
    const modernUsableW = pageWidth - modernMargin * 2;
    const pageHeight = doc.internal.pageSize.getHeight();
    const generatedDate = new Date().toLocaleDateString('es-MX', {
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
    });

    doc.setFillColor(0, 0, 0);
    doc.rect(0, 0, pageWidth, 2.5, 'F');

    drawPdfLogoFit(doc, pdfLogoData, modernMargin, 14, 144, 46, 'left');

    doc.setDrawColor(195, 195, 195);
    doc.setLineWidth(0.5);
    doc.line(178, 16, 178, 58);
    doc.line(596, 16, 596, 58);

    doc.setFont('helvetica', 'bold');
    doc.setFontSize(6.8);
    doc.setTextColor(105, 105, 105);
    doc.text('CONTROL DE PROMOTORAS', 190, 25);

    doc.setFontSize(13.5);
    doc.setTextColor(15, 15, 15);
    doc.text('REPORTE CONSOLIDADO DE DEBES', 190, 41);

    doc.setFont('helvetica', 'normal');
    doc.setFontSize(7.8);
    doc.setTextColor(75, 75, 75);
    doc.text(
      `PLAZA ${plazaName.toUpperCase()}   •   LOCALIDAD ${localidadName.toUpperCase()}   •   SEMANA ${formatDateStr(selectedWeek)}`,
      190,
      54,
      { maxWidth: 396 }
    );

    doc.setFont('helvetica', 'bold');
    doc.setFontSize(6.8);
    doc.setTextColor(105, 105, 105);
    doc.text('FECHA EMISIÓN', 608, 25);
    doc.text('GRUPOS', 608, 39);
    doc.text('MODALIDAD', 608, 53);

    doc.setFont('helvetica', 'normal');
    doc.setFontSize(7.6);
    doc.setTextColor(25, 25, 25);
    doc.text(generatedDate, pageWidth - modernMargin, 25, { align: 'right' });
    doc.setFont('helvetica', 'bold');
    doc.text(String(rows.length), pageWidth - modernMargin, 39, { align: 'right' });
    doc.setFont('helvetica', 'normal');
    doc.text('CONSOLIDADO', pageWidth - modernMargin, 53, { align: 'right' });

    const kpiY = 68;
    const kpiGap = 10;
    const kpiH = 34;
    const kpiW = (modernUsableW - kpiGap * 3) / 4;
    const kpiCards = [
      { label: 'DEBE ENTREGAR', value: formatCurrency(totals.debeEntregar) },
      { label: 'TOTAL A ENTREGAR', value: formatCurrency(totals.total) },
      { label: `FALLA (${totals.percentFalla.toFixed(1)}%)`, value: formatCurrency(totals.falla) },
      { label: 'VENTA TOTAL', value: formatCurrency(totals.venta) },
    ];

    kpiCards.forEach((card, idx) => {
      const cx = modernMargin + idx * (kpiW + kpiGap);
      doc.setFillColor(249, 249, 249);
      doc.setDrawColor(195, 195, 195);
      doc.setLineWidth(0.5);
      doc.rect(cx, kpiY, kpiW, kpiH, 'FD');

      doc.setFillColor(0, 0, 0);
      doc.rect(cx, kpiY, 2, kpiH, 'F');

      doc.setFont('helvetica', 'bold');
      doc.setFontSize(6.2);
      doc.setTextColor(100, 100, 100);
      doc.text(card.label, cx + 10, kpiY + 13);

      doc.setFontSize(11);
      doc.setTextColor(15, 15, 15);
      doc.text(card.value, cx + 10, kpiY + 27);
    });

    doc.autoTable({
      startY: 112,
      margin: { left: modernMargin, right: modernMargin, bottom: 30 },
      head: tableHeaders,
      body: pdfDataRows,
      theme: 'grid',
      styles: {
        font: 'helvetica',
        fontSize: 6.3,
        cellPadding: { top: 4.2, right: 3, bottom: 4.2, left: 3 },
        halign: 'right',
        valign: 'middle',
        textColor: [25, 25, 25],
        lineColor: [195, 195, 195],
        lineWidth: 0.4,
      },
      alternateRowStyles: {
        fillColor: [250, 250, 250],
      },
      headStyles: {
        fillColor: [0, 0, 0],
        textColor: [255, 255, 255],
        fontStyle: 'bold',
        fontSize: 6,
        halign: 'center',
        valign: 'middle',
        cellPadding: { top: 5.5, right: 2.5, bottom: 5.5, left: 2.5 },
        lineColor: [0, 0, 0],
        lineWidth: 0.5,
      },
      columnStyles: {
        0: { fontStyle: 'bold', halign: 'left', minCellWidth: 88, textColor: [15, 15, 15] },
        1: { halign: 'center' },
        2: { halign: 'center' },
        9: { halign: 'center' },
      },
      didParseCell: (data) => {
        if (data.row.section === 'body' && data.row.index === pdfDataRows.length - 1) {
          data.cell.styles.fontStyle = 'bold';
          data.cell.styles.fillColor = [244, 244, 244];
          data.cell.styles.textColor = [15, 15, 15];
          data.cell.styles.lineColor = [165, 165, 165];
          data.cell.styles.lineWidth = 0.5;
        }
      },
    });

    const totalPages = doc.getNumberOfPages();
    for (let i = 1; i <= totalPages; i++) {
      doc.setPage(i);
      doc.setDrawColor(200, 200, 200);
      doc.setLineWidth(0.5);
      doc.line(modernMargin, pageHeight - 22, pageWidth - modernMargin, pageHeight - 22);

      doc.setFont('helvetica', 'bold');
      doc.setFontSize(6.4);
      doc.setTextColor(40, 40, 40);
      doc.text(businessName, modernMargin, pageHeight - 12);
      const bW = doc.getTextWidth(businessName);

      doc.setFont('helvetica', 'normal');
      doc.setTextColor(115, 115, 115);
      doc.text('  •  REPORTE CONSOLIDADO DE DEBES', modernMargin + bW, pageHeight - 12);

      doc.setFontSize(6);
      doc.text('DOCUMENTO DE CONTROL INTERNO', pageWidth / 2, pageHeight - 12, { align: 'center' });

      doc.setFont('helvetica', 'bold');
      doc.setFontSize(6.6);
      doc.setTextColor(30, 30, 30);
      doc.text(`Página ${i} de ${totalPages}`, pageWidth - modernMargin, pageHeight - 12, { align: 'right' });
    }
  } else {
    // --- DISEÑO ORIGINAL (SIN LOGOTIPO) ---
    doc.setFillColor(30, 41, 59);
    doc.rect(0, 0, pageWidth, 40, 'F');

    doc.setFontSize(14);
    doc.setFont('helvetica', 'bold');
    doc.setTextColor(255, 255, 255);
    doc.text('CONTROL DE PROMOTORAS - REPORTE CONSOLIDADO DE DEBES', margin, 25);

    doc.setTextColor(30, 41, 59);
    doc.setFontSize(9);
    doc.setFont('helvetica', 'bold');
    doc.text('PLAZA:', margin, topMargin + 10);
    doc.text('LOCALIDAD:', margin, topMargin + 25);
    doc.text('SEMANA:', margin, topMargin + 40);

    doc.setFont('helvetica', 'normal');
    doc.text(plazaName.toUpperCase(), margin + 90, topMargin + 10);
    doc.text(localidadName.toUpperCase(), margin + 90, topMargin + 25);
    doc.text(formatDateStr(selectedWeek), margin + 90, topMargin + 40);

    const rightColX = pageWidth - margin - 185;
    doc.setFont('helvetica', 'bold');
    doc.text('FECHA GENERACIÓN:', rightColX, topMargin + 10);
    doc.text('TIPO DE REPORTE:', rightColX, topMargin + 25);

    doc.setFont('helvetica', 'normal');
    doc.text(new Date().toLocaleDateString('es-MX'), rightColX + 130, topMargin + 10);
    doc.text('CONSOLIDADO LOCALIDAD', rightColX + 130, topMargin + 25);

    doc.autoTable({
      startY: topMargin + 55,
      head: tableHeaders,
      body: pdfDataRows,
      theme: 'grid',
      styles: {
        fontSize: 7,
        cellPadding: 4,
        halign: 'center',
        valign: 'middle',
      },
      headStyles: {
        fillColor: [30, 41, 59],
        textColor: 255,
        fontStyle: 'bold',
      },
      columnStyles: {
        0: { fontStyle: 'bold', halign: 'left', minCellWidth: 100 },
      },
      didParseCell: (data) => {
        if (data.row.index === pdfDataRows.length - 1) {
          data.cell.styles.fontStyle = 'bold';
          data.cell.styles.fillColor = [241, 245, 249];
        }
      },
    });
  }

  return doc;
}
