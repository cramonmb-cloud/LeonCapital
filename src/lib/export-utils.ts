/**
 * Dynamic loaders for heavy client-side export libraries (jsPDF, autoTable, XLSX).
 * Keeps initial route bundles lean by loading PDF/Excel engines strictly on demand.
 */

export async function loadJsPDF(): Promise<typeof import('jspdf').default> {
  const jspdfMod: any = await import('jspdf');
  const JsPDFCtor =
    (typeof jspdfMod.jsPDF === 'function' ? jspdfMod.jsPDF : null) ||
    (typeof jspdfMod.default === 'function' ? jspdfMod.default : null) ||
    (typeof jspdfMod.default?.jsPDF === 'function' ? jspdfMod.default.jsPDF : null);

  if (!JsPDFCtor) {
    throw new Error('No se pudo inicializar el generador de PDF (jsPDF).');
  }

  const autoTableMod: any = await import('jspdf-autotable');
  const applyPlugin =
    autoTableMod.applyPlugin || autoTableMod.default?.applyPlugin;

  if (typeof JsPDFCtor.API?.autoTable !== 'function' && typeof applyPlugin === 'function') {
    applyPlugin(JsPDFCtor);
  }

  return JsPDFCtor;
}

export async function loadXLSX(): Promise<typeof import('xlsx')> {
  const mod: any = await import('xlsx');
  return mod?.utils ? mod : mod.default;
}
