/* Startpunkt des PDF.js-Workers: erst nachruesten, dann das Original laden. */
import './pdf-compat.mjs';
export * from './pdfjs/pdf.worker.mjs';
