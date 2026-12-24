import { loadJsPDF } from '@/lib/export-utils';
import { drawPdfLogoFit, loadPdfLogoData, type JsPDFWithAutoTable } from '@/lib/weekly-sheet-pdf';
import { parseLocalDate } from '@/lib/utils';

export interface DeterminacionFondosItem {
  promotoraName: string;
  localidadId?: string;
  localidadName: string;
  debeEntregar: number;
  abonosSalientes: number;
  cuotaBase: number;
  semExt: number;
  abonosEntrantes: number;
}

export interface DeterminacionFondosPdfParams {
  items: DeterminacionFondosItem[];
  localidades?: Array<{ id: string; name: string }>;
  layoutMode: 'combined' | 'separate';
  plazaName: string;
  selectedWeek: string;
  businessName?: string;
  executiveName?: string;
  showLogo?: boolean;
  logoUrl?: string;
}

function formatDateMX(dateString: string): string {
  if (!dateString) return '';
  const date = parseLocalDate(dateString);
  return date.toLocaleDateString('es-MX', { day: '2-digit', month: '2-digit', year: 'numeric' });
}

function formatCurrency(amount: number): string {
  return new Intl.NumberFormat('es-MX', {
    style: 'currency',
    currency: 'MXN',
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(amount || 0);
}

/**
 * Generates the official "DETERMINACION DE FONDOS" PDF (Letter Landscape).
 * Reused verbatim by BorradorDebeModal and the MCP hoja_venta_pdf tool (tipo="determinacion_fondos").
 */
export async function buildDeterminacionFondosDoc(
  params: DeterminacionFondosPdfParams
): Promise<JsPDFWithAutoTable> {
  const {
    items,
    localidades = [],
    layoutMode,
    plazaName,
    selectedWeek,
    showLogo = false,
    logoUrl = '',
  } = params;
  const businessName = (params.businessName?.trim() || 'CREDICONTROL').toUpperCase();
  const calculatedPromotoras = [...items];

  const JsPDFCtor = await loadJsPDF();
  const doc = new JsPDFCtor({ orientation: 'landscape', unit: 'pt', format: 'letter' }) as JsPDFWithAutoTable;
  const pageWidth = doc.internal.pageSize.getWidth();
  const pageHeight = doc.internal.pageSize.getHeight();
  const margin = 25;

  const printDateStr = new Date().toLocaleDateString('es-MX', { day: '2-digit', month: '2-digit', year: 'numeric' });
  const weekDateFormatted = formatDateMX(selectedWeek);
  const pdfLogoData = showLogo && logoUrl ? await loadPdfLogoData(logoUrl) : null;

  const modernMargin = 24;
  const modernUsableW = pageWidth - modernMargin * 2; // 744 pt

  const drawInstitutionalHeader = (
    title: string,
    pageNum: number,
    coordName: string,
    currentPlazaName: string
  ) => {
    if (pdfLogoData) {
      // --- REDISEÑO MODERNO MONOCROMÁTICO (OPTIMIZADO PARA IMPRESIÓN B/N) ---
      doc.setFillColor(0, 0, 0);
      doc.rect(0, 0, pageWidth, 3, 'F');

      // Logotipo a la izquierda (más grande y equilibrado)
      drawPdfLogoFit(doc, pdfLogoData, modernMargin, 10, 148, 48, 'left');

      // Divisor vertical 1
      const div1X = 182;
      doc.setDrawColor(195, 195, 195);
      doc.setLineWidth(0.5);
      doc.line(div1X, 14, div1X, 55);

      // Divisor vertical 2 (ficha derecha amplia para no recortar plaza)
      const div2X = 558;
      doc.line(div2X, 14, div2X, 55);

      // Centro: Título y periodo
      const centerX = div1X + 12;
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(6.6);
      doc.setTextColor(105, 105, 105);
      doc.text('REPORTE OPERATIVO SEMANAL', centerX, 24);

      doc.setFontSize(13.5);
      doc.setTextColor(15, 15, 15);
      doc.text(title, centerX, 39);

      doc.setFont('helvetica', 'normal');
      doc.setFontSize(7.6);
      doc.setTextColor(75, 75, 75);
      doc.text(`SEMANA DEL ${weekDateFormatted}`, centerX, 51);

      // Derecha: Fecha, página y plaza completa (sin recorte)
      const rightLabelX = div2X + 12;
      const rightValMaxW = pageWidth - modernMargin - (rightLabelX + 42);
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(6.6);
      doc.setTextColor(105, 105, 105);
      doc.text('EMISIÓN', rightLabelX, 25);
      doc.text('PÁGINA', rightLabelX, 38);
      doc.text('PLAZA', rightLabelX, 51);

      doc.setFont('helvetica', 'normal');
      doc.setFontSize(7.2);
      doc.setTextColor(25, 25, 25);
      doc.text(printDateStr, pageWidth - modernMargin, 25, { align: 'right' });
      doc.setFont('helvetica', 'bold');
      doc.text(String(pageNum), pageWidth - modernMargin, 38, { align: 'right' });
      doc.setFont('helvetica', 'normal');
      doc.text(currentPlazaName.toUpperCase(), pageWidth - modernMargin, 51, { align: 'right', maxWidth: rightValMaxW });

      // Franja de metadatos suave en blanco y negro
      const stripY = 65;
      const stripH = 21;
      doc.setFillColor(249, 249, 249);
      doc.setDrawColor(195, 195, 195);
      doc.setLineWidth(0.5);
      doc.rect(modernMargin, stripY, modernUsableW, stripH, 'FD');

      const isConsolidatedCoord = coordName.trim().toUpperCase() === 'CONSOLIDADO PLAZA';
      doc.setFontSize(7);
      doc.setFont('helvetica', 'bold');

      if (isConsolidatedCoord) {
        doc.setTextColor(90, 90, 90);
        doc.text('EJECUTIVO:', modernMargin + 10, stripY + 13);
        doc.setDrawColor(170, 170, 170);
        doc.setLineWidth(0.45);
        doc.line(modernMargin + 60, stripY + 14.5, 340, stripY + 14.5);

        doc.setTextColor(90, 90, 90);
        doc.text('PLAZA:', 390, stripY + 13);
        doc.setTextColor(20, 20, 20);
        doc.text(currentPlazaName.toUpperCase(), 424, stripY + 13, { maxWidth: 332 });
      } else {
        doc.setTextColor(90, 90, 90);
        doc.text('COORDINADOR:', modernMargin + 10, stripY + 13);
        doc.setTextColor(20, 20, 20);
        doc.text(coordName.toUpperCase(), modernMargin + 70, stripY + 13, { maxWidth: 205 });

        doc.setTextColor(90, 90, 90);
        doc.text('EJECUTIVO:', 305, stripY + 13);
        doc.setDrawColor(170, 170, 170);
        doc.setLineWidth(0.45);
        doc.line(354, stripY + 14.5, 540, stripY + 14.5);

        doc.setTextColor(90, 90, 90);
        doc.text('PLAZA:', 562, stripY + 13);
        doc.setTextColor(20, 20, 20);
        doc.text(currentPlazaName.toUpperCase(), 594, stripY + 13, { maxWidth: 162 });
      }
      return;
    }

    // --- DISEÑO ORIGINAL (SIN LOGOTIPO) ---
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(8);
    doc.setTextColor(0, 0, 0);
    doc.text(printDateStr, pageWidth - margin, 18, { align: 'right' });
    doc.text(`Página ${pageNum}`, pageWidth - margin, 28, { align: 'right' });

    doc.setFont('helvetica', 'normal');
    doc.setFontSize(8.5);
    doc.text('-', pageWidth / 2, 12, { align: 'center' });

    doc.setFont('helvetica', 'bold');
    doc.setFontSize(10.5);
    doc.text(title, pageWidth / 2, 23, { align: 'center' });

    doc.setFont('helvetica', 'normal');
    doc.setFontSize(8);
    doc.text(`DEL ${weekDateFormatted}`, pageWidth / 2, 33, { align: 'center' });

    const metaY = 47;
    doc.setFontSize(7.5);

    doc.setFont('helvetica', 'bold');
    doc.text('Coordinador', margin, metaY);
    doc.text(coordName.toUpperCase(), margin + 55, metaY);

    doc.text('Ejecutivo', 300, metaY);

    doc.text('Plaza', 600, metaY);
    doc.text(currentPlazaName.toUpperCase(), 630, metaY);
  };

  const drawInstitutionalFooter = (finalY: number, totalDebe: number, pageNum: number) => {
    if (pdfLogoData) {
      let startY = finalY + 14;
      if (startY + 96 > pageHeight - 28) {
        doc.addPage('letter', 'landscape');
        startY = 28;
      }

      const cardX = modernMargin;
      const cardW = 266;
      const cardH = 82;
      doc.setFillColor(255, 255, 255);
      doc.setDrawColor(190, 190, 190);
      doc.setLineWidth(0.5);
      doc.rect(cardX, startY, cardW, cardH, 'FD');

      doc.setFillColor(0, 0, 0);
      doc.rect(cardX, startY, cardW, 15.5, 'F');
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(6.8);
      doc.setTextColor(255, 255, 255);
      doc.text('RELACIÓN DE GASTOS', cardX + 9, startY + 10.5);

      const expenseRows = [
        { label: 'GASTOS', amount: 0 },
        { label: 'FONDO', amount: 0 },
        { label: 'A ENTREGAR', amount: totalDebe },
        { label: 'EXTRAS', amount: 0 },
      ];
      expenseRows.forEach((row, idx) => {
        const ry = startY + 26 + idx * 10.5;
        doc.setFont('helvetica', 'normal');
        doc.setFontSize(6.8);
        doc.setTextColor(75, 75, 75);
        doc.text(row.label, cardX + 9, ry);
        if (row.amount > 0) {
          doc.setTextColor(15, 15, 15);
          doc.setFont('helvetica', 'bold');
          doc.text(formatCurrency(row.amount), cardX + cardW - 9, ry, { align: 'right' });
        } else {
          doc.setDrawColor(175, 175, 175);
          doc.setLineWidth(0.45);
          doc.line(cardX + cardW - 96, ry + 0.5, cardX + cardW - 9, ry + 0.5);
        }
        if (idx < expenseRows.length - 1) {
          doc.setDrawColor(232, 232, 232);
          doc.setLineWidth(0.35);
          doc.line(cardX + 9, ry + 2.8, cardX + cardW - 9, ry + 2.8);
        }
      });

      doc.setFillColor(244, 244, 244);
      doc.rect(cardX + 0.3, startY + cardH - 18, cardW - 0.6, 17.7, 'F');
      doc.setDrawColor(175, 175, 175);
      doc.setLineWidth(0.5);
      doc.line(cardX, startY + cardH - 18, cardX + cardW, startY + cardH - 18);
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(7.5);
      doc.setTextColor(15, 15, 15);
      doc.text('GRAN TOTAL', cardX + 9, startY + cardH - 6.5);
      if (totalDebe > 0) {
        doc.text(formatCurrency(totalDebe), cardX + cardW - 9, startY + cardH - 6.5, { align: 'right' });
      } else {
        doc.setDrawColor(160, 160, 160);
        doc.setLineWidth(0.5);
        doc.line(cardX + cardW - 96, startY + cardH - 6, cardX + cardW - 9, startY + cardH - 6);
      }

      const obsX = cardX + cardW + 14;
      const obsW = modernUsableW - cardW - 14;
      const obsH = cardH;
      doc.setFillColor(255, 255, 255);
      doc.setDrawColor(190, 190, 190);
      doc.setLineWidth(0.5);
      doc.rect(obsX, startY, obsW, obsH, 'FD');

      doc.setFillColor(0, 0, 0);
      doc.rect(obsX, startY, obsW, 15.5, 'F');
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(6.8);
      doc.setTextColor(255, 255, 255);
      doc.text('OBSERVACIONES', obsX + 9, startY + 10.5);

      doc.setDrawColor(210, 210, 210);
      doc.setLineWidth(0.4);
      for (let lineIdx = 0; lineIdx < 4; lineIdx++) {
        const ly = startY + 29 + lineIdx * 13.5;
        doc.line(obsX + 9, ly, obsX + obsW - 9, ly);
      }

      doc.setDrawColor(200, 200, 200);
      doc.setLineWidth(0.5);
      doc.line(modernMargin, pageHeight - 20, pageWidth - modernMargin, pageHeight - 20);
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(6.2);
      doc.setTextColor(40, 40, 40);
      doc.text(businessName, modernMargin, pageHeight - 10);
      const bW = doc.getTextWidth(businessName);
      doc.setFont('helvetica', 'normal');
      doc.setTextColor(115, 115, 115);
      doc.text('  •  DETERMINACIÓN DE FONDOS', modernMargin + bW, pageHeight - 10);
      doc.setFont('helvetica', 'bold');
      doc.setTextColor(30, 30, 30);
      doc.text(`Página ${pageNum}`, pageWidth - modernMargin, pageHeight - 10, { align: 'right' });
      return;
    }

    // --- PIE ORIGINAL (SIN LOGOTIPO) ---
    let startY = finalY + 13;
    if (startY + 92 > pageHeight - margin) {
      doc.addPage('letter', 'landscape');
      startY = 35;
    }

    doc.setFont('helvetica', 'bold');
    doc.setFontSize(7.5);
    doc.setTextColor(0, 0, 0);
    doc.text('Relación de Gastos', margin, startY);

    const labelX = 245;
    const valX = 305;
    const lineSpacing = 9.5;

    doc.setFont('helvetica', 'normal');
    doc.setFontSize(7);
    doc.text('GASTOS', labelX, startY + 11, { align: 'right' });
    doc.text('$0.00', valX, startY + 11, { align: 'right' });

    doc.text('FONDO', labelX, startY + 11 + lineSpacing, { align: 'right' });
    doc.text('$0.00', valX, startY + 11 + lineSpacing, { align: 'right' });

    doc.text('A ENTREGAR', labelX, startY + 11 + lineSpacing * 2, { align: 'right' });
    doc.text(formatCurrency(totalDebe), valX, startY + 11 + lineSpacing * 2, { align: 'right' });

    doc.text('EXTRAS', labelX, startY + 11 + lineSpacing * 3, { align: 'right' });
    doc.text('$0.00', valX, startY + 11 + lineSpacing * 3, { align: 'right' });

    doc.setDrawColor(0, 0, 0);
    doc.setLineWidth(0.5);
    doc.line(labelX - 45, startY + 11 + lineSpacing * 3.6, valX + 2, startY + 11 + lineSpacing * 3.6);

    doc.setFont('helvetica', 'bold');
    doc.text('GRAN TOTAL', labelX, startY + 11 + lineSpacing * 4.8, { align: 'right' });
    doc.text(formatCurrency(totalDebe), valX, startY + 11 + lineSpacing * 4.8, { align: 'right' });

    doc.setFont('helvetica', 'bold');
    doc.setFontSize(7.5);
    doc.text('Observaciones', 360, startY);

    const sigY = startY + 68;
    doc.setDrawColor(0, 0, 0);
    doc.setLineWidth(0.5);

    doc.line(360, sigY, 515, sigY);
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(7);
    doc.text('Firma de Entrega', 437, sigY + 9, { align: 'center' });

    doc.line(575, sigY, 730, sigY);
    doc.text('Firma de Recibido', 652, sigY + 9, { align: 'center' });
  };

  const tableHeaders = [[
    'Grupo',
    '%',
    'Debe Entregar',
    'Falla',
    'Efectivo',
    'Recuperado',
    'Total',
    'Diferencia',
    '%Falla',
    'Venta',
    'Comisión',
    'Supervisión',
    'Abono Ent',
    'Abono Sal',
    'Sem Ext',
  ]];

  const tableStyles = pdfLogoData
    ? {
        font: 'helvetica' as const,
        fontSize: 6.4,
        cellPadding: { top: 3.4, right: 2.2, bottom: 3.4, left: 2.2 },
        valign: 'middle' as const,
        lineColor: [195, 195, 195] as [number, number, number],
        lineWidth: 0.4,
        textColor: [25, 25, 25] as [number, number, number],
        fillColor: [255, 255, 255] as [number, number, number],
      }
    : {
        font: 'helvetica' as const,
        fontSize: 6.5,
        cellPadding: { top: 2.2, right: 2, bottom: 2.2, left: 2 },
        valign: 'middle' as const,
        lineColor: [40, 40, 40] as [number, number, number],
        lineWidth: 0.4,
        textColor: [0, 0, 0] as [number, number, number],
        fillColor: [255, 255, 255] as [number, number, number],
      };

  const alternateRowStyles = pdfLogoData ? { fillColor: [250, 250, 250] as [number, number, number] } : undefined;

  const headStyles = pdfLogoData
    ? {
        fillColor: [0, 0, 0] as [number, number, number],
        textColor: [255, 255, 255] as [number, number, number],
        fontStyle: 'bold' as const,
        fontSize: 6.1,
        halign: 'center' as const,
        valign: 'middle' as const,
        cellPadding: { top: 4.8, right: 2, bottom: 4.8, left: 2 },
        lineColor: [0, 0, 0] as [number, number, number],
        lineWidth: 0.5,
      }
    : {
        fillColor: [255, 255, 255] as [number, number, number],
        textColor: [0, 0, 0] as [number, number, number],
        fontStyle: 'bold' as const,
        fontSize: 6.5,
        halign: 'center' as const,
        valign: 'middle' as const,
        lineColor: [0, 0, 0] as [number, number, number],
        lineWidth: 0.5,
      };

  const footStyles = pdfLogoData
    ? {
        fillColor: [244, 244, 244] as [number, number, number],
        textColor: [15, 15, 15] as [number, number, number],
        fontStyle: 'bold' as const,
        fontSize: 6.5,
        cellPadding: { top: 4, right: 2.2, bottom: 4, left: 2.2 },
        lineColor: [165, 165, 165] as [number, number, number],
        lineWidth: 0.5,
      }
    : {
        fillColor: [255, 255, 255] as [number, number, number],
        textColor: [0, 0, 0] as [number, number, number],
        fontStyle: 'bold' as const,
        fontSize: 6.5,
        lineColor: [0, 0, 0] as [number, number, number],
        lineWidth: 0.5,
      };

  const columnStyles = pdfLogoData
    ? {
        0: { halign: 'left' as const, fontStyle: 'bold' as const, cellWidth: 118, textColor: [0, 0, 0] as [number, number, number] },
        1: { halign: 'center' as const, cellWidth: 30 },
        2: { halign: 'right' as const, cellWidth: 51 },
        3: { halign: 'right' as const, cellWidth: 43 },
        4: { halign: 'right' as const, cellWidth: 49 },
        5: { halign: 'right' as const, cellWidth: 45 },
        6: { halign: 'right' as const, cellWidth: 51 },
        7: { halign: 'right' as const, cellWidth: 43 },
        8: { halign: 'center' as const, cellWidth: 34 },
        9: { halign: 'right' as const, cellWidth: 46 },
        10: { halign: 'right' as const, cellWidth: 46 },
        11: { halign: 'right' as const, cellWidth: 46 },
        12: { halign: 'right' as const, cellWidth: 48 },
        13: { halign: 'right' as const, cellWidth: 50 },
        14: { halign: 'right' as const, cellWidth: 44 },
      }
    : {
        0: { halign: 'left' as const, fontStyle: 'bold' as const, cellWidth: 105 },
        1: { halign: 'center' as const, cellWidth: 32 },
        2: { halign: 'right' as const, cellWidth: 49 },
        3: { halign: 'right' as const, cellWidth: 42 },
        4: { halign: 'right' as const, cellWidth: 49 },
        5: { halign: 'right' as const, cellWidth: 42 },
        6: { halign: 'right' as const, cellWidth: 49 },
        7: { halign: 'right' as const, cellWidth: 42 },
        8: { halign: 'center' as const, cellWidth: 34 },
        9: { halign: 'right' as const, cellWidth: 42 },
        10: { halign: 'right' as const, cellWidth: 44 },
        11: { halign: 'right' as const, cellWidth: 46 },
        12: { halign: 'right' as const, cellWidth: 44 },
        13: { halign: 'right' as const, cellWidth: 50 },
        14: { halign: 'right' as const, cellWidth: 38 },
      };

  const activeMargin = pdfLogoData ? modernMargin : margin;
  const activeTableStartY = pdfLogoData ? 95 : 55;

  if (layoutMode === 'combined') {
    calculatedPromotoras.sort((a, b) => {
      const locCompare = a.localidadName.localeCompare(b.localidadName);
      if (locCompare !== 0) return locCompare;
      return a.promotoraName.localeCompare(b.promotoraName);
    });

    drawInstitutionalHeader('DETERMINACION DE FONDOS', 1, 'CONSOLIDADO PLAZA', plazaName);

    let totalDebePlaza = 0;
    let totalAbonosSalientesPlaza = 0;
    let totalSemExtPlaza = 0;
    let totalAbonosEntrantesPlaza = 0;
    const pdfRows = calculatedPromotoras.map((item) => {
      totalDebePlaza += item.debeEntregar;
      totalAbonosSalientesPlaza += item.abonosSalientes;
      totalSemExtPlaza += item.semExt;
      totalAbonosEntrantesPlaza += item.abonosEntrantes;
      return [
        `${item.localidadName.toUpperCase()} - ${item.promotoraName.toUpperCase()}`,
        '',
        item.debeEntregar > 0 ? formatCurrency(item.debeEntregar) : '',
        '',
        '',
        '',
        '',
        '',
        '',
        '',
        '',
        '',
        item.abonosEntrantes > 0 ? formatCurrency(item.abonosEntrantes) : '',
        item.abonosSalientes > 0 ? formatCurrency(item.abonosSalientes) : '',
        item.semExt > 0 ? formatCurrency(item.semExt) : '',
      ];
    });

    const pdfFoot = [[
      'TOTALES',
      '',
      formatCurrency(totalDebePlaza),
      '',
      '',
      '',
      '',
      '',
      '',
      '',
      '',
      '',
      totalAbonosEntrantesPlaza > 0 ? formatCurrency(totalAbonosEntrantesPlaza) : '',
      totalAbonosSalientesPlaza > 0 ? formatCurrency(totalAbonosSalientesPlaza) : '',
      totalSemExtPlaza > 0 ? formatCurrency(totalSemExtPlaza) : '',
    ]];

    doc.autoTable({
      startY: activeTableStartY,
      head: tableHeaders,
      body: pdfRows,
      foot: pdfFoot,
      theme: 'grid',
      styles: tableStyles,
      alternateRowStyles,
      headStyles,
      footStyles,
      columnStyles,
      margin: { left: activeMargin, right: activeMargin, bottom: pdfLogoData ? 28 : 20 },
    });

    const finalY = doc.lastAutoTable?.finalY || 200;
    drawInstitutionalFooter(finalY, totalDebePlaza, 1);
  } else {
    let pageCount = 0;
    for (const loc of localidades) {
      const locPromotoras = calculatedPromotoras
        .filter((cp) => cp.localidadId === loc.id)
        .sort((a, b) => a.promotoraName.localeCompare(b.promotoraName));

      if (locPromotoras.length === 0) continue;

      pageCount++;
      if (pageCount > 1) {
        doc.addPage('letter', 'landscape');
      }

      drawInstitutionalHeader('DETERMINACION DE FONDOS', pageCount, loc.name, plazaName);

      let totalDebeLoc = 0;
      let totalAbonosSalientesLoc = 0;
      let totalSemExtLoc = 0;
      let totalAbonosEntrantesLoc = 0;
      const pdfRows = locPromotoras.map((item) => {
        totalDebeLoc += item.debeEntregar;
        totalAbonosSalientesLoc += item.abonosSalientes;
        totalSemExtLoc += item.semExt;
        totalAbonosEntrantesLoc += item.abonosEntrantes;
        return [
          item.promotoraName.toUpperCase(),
          '',
          item.debeEntregar > 0 ? formatCurrency(item.debeEntregar) : '',
          '',
          '',
          '',
          '',
          '',
          '',
          '',
          '',
          '',
          item.abonosEntrantes > 0 ? formatCurrency(item.abonosEntrantes) : '',
          item.abonosSalientes > 0 ? formatCurrency(item.abonosSalientes) : '',
          item.semExt > 0 ? formatCurrency(item.semExt) : '',
        ];
      });

      const pdfFoot = [[
        'TOTALES',
        '',
        formatCurrency(totalDebeLoc),
        '',
        '',
        '',
        '',
        '',
        '',
        '',
        '',
        '',
        totalAbonosEntrantesLoc > 0 ? formatCurrency(totalAbonosEntrantesLoc) : '',
        totalAbonosSalientesLoc > 0 ? formatCurrency(totalAbonosSalientesLoc) : '',
        totalSemExtLoc > 0 ? formatCurrency(totalSemExtLoc) : '',
      ]];

      doc.autoTable({
        startY: activeTableStartY,
        head: tableHeaders,
        body: pdfRows,
        foot: pdfFoot,
        theme: 'grid',
        styles: tableStyles,
        alternateRowStyles,
        headStyles,
        footStyles,
        columnStyles,
        margin: { left: activeMargin, right: activeMargin, bottom: pdfLogoData ? 28 : 20 },
      });

      const finalY = doc.lastAutoTable?.finalY || 200;
      drawInstitutionalFooter(finalY, totalDebeLoc, pageCount);
    }
  }

  return doc;
}
