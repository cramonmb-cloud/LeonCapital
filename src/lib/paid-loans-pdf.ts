import { loadJsPDF } from '@/lib/export-utils';
import {
  drawPdfLogoFit,
  loadPdfLogoData,
  type JsPDFWithAutoTable,
} from '@/lib/weekly-sheet-pdf';
import type { PaidLoanExportRow } from '@/app/inicio/prestamos-pagados/actions';

export interface PaidLoansSignaturePdfParams {
  rows: PaidLoanExportRow[];
  startDate: string; // YYYY-MM-DD
  endDate: string; // YYYY-MM-DD
  queriedAt: string; // ISO
  businessName?: string;
  showLogo?: boolean;
  logoUrl?: string;
}

function formatYmdDMY(ymd: string): string {
  const m = String(ymd || '').match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) return ymd || '';
  return `${m[3]}/${m[2]}/${m[1]}`;
}

function formatQueriedAtMX(iso: string): string {
  const d = new Date(iso);
  if (isNaN(d.getTime())) return iso;
  return d.toLocaleDateString('es-MX', {
    timeZone: 'America/Mexico_City',
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
  });
}

/**
 * Generates a print-ready monochrome PDF for returning paid-off pagarés/documents.
 * Rule: 1 dedicated page per group (even if it only has 1 client).
 * If a group has too many clients, auto-paginates onto 2+ pages for that same group.
 */
export async function buildPaidLoansSignatureDoc(
  params: PaidLoansSignaturePdfParams
): Promise<JsPDFWithAutoTable> {
  const {
    rows,
    startDate,
    endDate,
    queriedAt,
    showLogo = false,
    logoUrl = '',
  } = params;

  const businessName = (params.businessName?.trim() || 'CREDICONTROL').toUpperCase();
  const JsPDFCtor = await loadJsPDF();
  const doc = new JsPDFCtor({
    orientation: 'portrait',
    unit: 'pt',
    format: 'letter',
  }) as JsPDFWithAutoTable;

  const pageWidth = doc.internal.pageSize.getWidth(); // 612 pt
  const pageHeight = doc.internal.pageSize.getHeight(); // 792 pt
  const margin = 28;
  const usableW = pageWidth - margin * 2; // 556 pt

  const pdfLogoData = showLogo && logoUrl ? await loadPdfLogoData(logoUrl) : null;
  const queryDateStr = formatQueriedAtMX(queriedAt);
  const rangeStr = `${formatYmdDMY(startDate)} AL ${formatYmdDMY(endDate)}`;

  // Group rows strictly by promotoraId (preserving sorted order)
  const groupOrder: string[] = [];
  const groupsMap = new Map<string, PaidLoanExportRow[]>();
  for (const row of rows) {
    const key = row.promotoraId || row.promotoraName || 'sin_grupo';
    let list = groupsMap.get(key);
    if (!list) {
      list = [];
      groupsMap.set(key, list);
      groupOrder.push(key);
    }
    list.push(row);
  }

  const drawGroupHeader = (
    groupRows: PaidLoanExportRow[],
    pageInGroup: number
  ) => {
    const sample = groupRows[0];

    // Crisp monochrome top accent bar
    doc.setFillColor(0, 0, 0);
    doc.rect(0, 0, pageWidth, 4, 'F');

    let headerBottomY = 22;

    if (pdfLogoData) {
      drawPdfLogoFit(doc, pdfLogoData, margin, 12, 118, 38, 'left');

      doc.setDrawColor(195, 195, 195);
      doc.setLineWidth(0.5);
      doc.line(margin + 128, 15, margin + 128, 49);

      const textX = margin + 140;
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(6.5);
      doc.setTextColor(100, 100, 100);
      doc.text('ENTREGA DE DOCUMENTOS / PAGARÉS', textX, 22);

      doc.setFontSize(12);
      doc.setTextColor(0, 0, 0);
      doc.text('PRÉSTAMOS PAGADOS / LIQUIDADOS', textX, 36);

      doc.setFont('helvetica', 'normal');
      doc.setFontSize(7.5);
      doc.setTextColor(70, 70, 70);
      doc.text(`RANGO: ${rangeStr}`, textX, 47);

      // Right side query date & page counter
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(6.5);
      doc.setTextColor(100, 100, 100);
      doc.text('FECHA DE CONSULTA', pageWidth - margin, 22, { align: 'right' });
      doc.setFontSize(8.5);
      doc.setTextColor(0, 0, 0);
      doc.text(queryDateStr, pageWidth - margin, 34, { align: 'right' });
      doc.setFont('helvetica', 'normal');
      doc.setFontSize(7);
      doc.setTextColor(80, 80, 80);
      doc.text(`HOJA ${pageInGroup} DEL GRUPO`, pageWidth - margin, 47, { align: 'right' });

      headerBottomY = 60;
    } else {
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(7);
      doc.setTextColor(100, 100, 100);
      doc.text(`${businessName}  •  ENTREGA DE DOCUMENTOS / PAGARÉS`, margin, 24);

      doc.setFontSize(13.5);
      doc.setTextColor(0, 0, 0);
      doc.text('PRÉSTAMOS PAGADOS / LIQUIDADOS', margin, 40);

      doc.setFont('helvetica', 'normal');
      doc.setFontSize(8);
      doc.setTextColor(70, 70, 70);
      doc.text(`RANGO CONSULTADO: ${rangeStr}`, margin, 52);

      doc.setFont('helvetica', 'bold');
      doc.setFontSize(6.5);
      doc.setTextColor(100, 100, 100);
      doc.text('FECHA DE CONSULTA', pageWidth - margin, 24, { align: 'right' });
      doc.setFontSize(9);
      doc.setTextColor(0, 0, 0);
      doc.text(queryDateStr, pageWidth - margin, 37, { align: 'right' });
      doc.setFont('helvetica', 'normal');
      doc.setFontSize(7.2);
      doc.setTextColor(80, 80, 80);
      doc.text(`HOJA ${pageInGroup} DEL GRUPO`, pageWidth - margin, 52, { align: 'right' });

      headerBottomY = 62;
    }

    // Metadata strip for the group
    const stripH = 28;
    doc.setFillColor(246, 246, 246);
    doc.setDrawColor(160, 160, 160);
    doc.setLineWidth(0.5);
    doc.rect(margin, headerBottomY, usableW, stripH, 'FD');

    const col1X = margin + 8;
    const col2X = margin + 150;
    const col3X = margin + 310;
    const col4X = pageWidth - margin - 8;

    doc.setFont('helvetica', 'bold');
    doc.setFontSize(6);
    doc.setTextColor(100, 100, 100);
    doc.text('PLAZA', col1X, headerBottomY + 10);
    doc.text('LOCALIDAD', col2X, headerBottomY + 10);
    doc.text('GRUPO / PROMOTORA', col3X, headerBottomY + 10);
    doc.text('TOTAL CLIENTES', col4X, headerBottomY + 10, { align: 'right' });

    doc.setFont('helvetica', 'bold');
    doc.setFontSize(8.2);
    doc.setTextColor(0, 0, 0);
    doc.text(sample.plazaName, col1X, headerBottomY + 21.5, { maxWidth: 135 });
    doc.text(sample.localidadName, col2X, headerBottomY + 21.5, { maxWidth: 152 });
    doc.text(sample.promotoraName, col3X, headerBottomY + 21.5, { maxWidth: 175 });
    doc.text(String(groupRows.length), col4X, headerBottomY + 21.5, { align: 'right' });

    // Short legal confirmation line
    doc.setFont('helvetica', 'italic');
    doc.setFontSize(7.2);
    doc.setTextColor(70, 70, 70);
    doc.text(
      'Al firmar, confirmo haber recibido de conformidad mi pagaré y/o documentación por liquidación total del crédito sin adeudo pendiente.',
      margin,
      headerBottomY + stripH + 14
    );
  };

  const drawFooter = (pageLabel: string) => {
    const footerY = pageHeight - 24;
    doc.setDrawColor(190, 190, 190);
    doc.setLineWidth(0.5);
    doc.line(margin, footerY - 8, pageWidth - margin, footerY - 8);

    doc.setFont('helvetica', 'bold');
    doc.setFontSize(6.5);
    doc.setTextColor(40, 40, 40);
    doc.text(businessName, margin, footerY + 2);
    const bw = doc.getTextWidth(businessName);
    doc.setFont('helvetica', 'normal');
    doc.setTextColor(110, 110, 110);
    doc.text(`  •  CONTROL DE ENTREGA DE PAGARÉS  •  CONSULTADO EL ${queryDateStr}`, margin + bw, footerY + 2);

    doc.setFont('helvetica', 'bold');
    doc.setTextColor(30, 30, 30);
    doc.text(pageLabel, pageWidth - margin, footerY + 2, { align: 'right' });
  };

  // Track exact page ranges for each group so we can stamp "Página X de Y" cleanly
  const groupPageMeta: Array<{ pageIndex: number; label: string }> = [];

  groupOrder.forEach((groupKey, gIdx) => {
    const groupRows = groupsMap.get(groupKey) || [];
    if (groupRows.length === 0) return;

    if (gIdx > 0) {
      doc.addPage('letter', 'portrait');
    }

    const startPageNum = doc.getNumberOfPages();
    const tableStartY = 114;

    const bodyRows = groupRows.map((row, idx) => [
      String(idx + 1),
      formatYmdDMY(row.paidOffDate),
      row.promotoraName,
      row.clientName,
      '', // Blank generous signature area
    ]);

    doc.autoTable({
      startY: tableStartY,
      head: [['#', 'FECHA', 'GRUPO', 'CLIENTE', 'FIRMA']],
      body: bodyRows,
      showHead: 'everyPage',
      theme: 'grid',
      margin: {
        top: tableStartY,
        left: margin,
        right: margin,
        bottom: 42,
      },
      styles: {
        font: 'helvetica',
        fontSize: 8.2,
        textColor: [20, 20, 20],
        lineColor: [130, 130, 130],
        lineWidth: 0.5,
        valign: 'middle',
        cellPadding: { top: 6, right: 6, bottom: 6, left: 6 },
        minCellHeight: 46, // Generous space for physical signature
        fillColor: [255, 255, 255],
      },
      headStyles: {
        fillColor: [0, 0, 0],
        textColor: [255, 255, 255],
        fontStyle: 'bold',
        fontSize: 8,
        halign: 'center',
        valign: 'middle',
        minCellHeight: 22,
        cellPadding: { top: 5, right: 5, bottom: 5, left: 5 },
        lineColor: [0, 0, 0],
        lineWidth: 0.5,
      },
      columnStyles: {
        0: { cellWidth: 26, halign: 'center', fontStyle: 'bold', textColor: [80, 80, 80] },
        1: { cellWidth: 66, halign: 'center' },
        2: { cellWidth: 112, halign: 'left', fontSize: 7.6 },
        3: { cellWidth: 180, halign: 'left', fontStyle: 'bold', fontSize: 8 },
        4: { cellWidth: 172, halign: 'center' },
      },
      didDrawCell: (data: any) => {
        // Draw crisp signature baseline inside every FIRMA body cell
        if (data.section === 'body' && data.column.index === 4) {
          const lineY = data.cell.y + data.cell.height - 10;
          doc.setDrawColor(120, 120, 120);
          doc.setLineWidth(0.5);
          doc.line(data.cell.x + 12, lineY, data.cell.x + data.cell.width - 12, lineY);
          doc.setFont('helvetica', 'normal');
          doc.setFontSize(5.5);
          doc.setTextColor(135, 135, 135);
          doc.text('FIRMA DE RECIBIDO', data.cell.x + data.cell.width / 2, lineY + 6.5, {
            align: 'center',
          });
        }
      },
      didDrawPage: (data: any) => {
        const pageInGroup = doc.getNumberOfPages() - startPageNum + 1;
        drawGroupHeader(groupRows, pageInGroup);
        void data;
      },
    });

    const endPageNum = doc.getNumberOfPages();
    const pagesInGroup = endPageNum - startPageNum + 1;
    for (let p = startPageNum; p <= endPageNum; p++) {
      const localIdx = p - startPageNum + 1;
      groupPageMeta.push({
        pageIndex: p,
        label: `Grupo: ${groupRows[0].promotoraName} (${localIdx}/${pagesInGroup})`,
      });
    }
  });

  // Stamp footers on every page with group-local page numbers
  for (const item of groupPageMeta) {
    doc.setPage(item.pageIndex);
    drawFooter(item.label);
  }

  return doc;
}
