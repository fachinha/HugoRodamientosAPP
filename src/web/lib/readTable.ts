import Papa from 'papaparse';
import readXlsxFile from 'read-excel-file/browser';

/**
 * Lee un CSV o .xlsx como tabla (filas de celdas). Los CSV de GestionFE y Excel suelen venir en
 * Windows-1252: si el archivo no es UTF-8 válido se lee así, para respetar acentos y ñ.
 */
export async function readTableFromFile(file: File): Promise<unknown[][]> {
  const ext = file.name.split('.').pop()?.toLowerCase();
  if (ext === 'csv' || ext === 'txt') {
    const buf = await file.arrayBuffer();
    let content: string;
    try {
      content = new TextDecoder('utf-8', { fatal: true }).decode(buf);
    } catch {
      content = new TextDecoder('windows-1252').decode(buf);
    }
    return Papa.parse<string[]>(content.replace(/^﻿/, ''), { header: false, skipEmptyLines: true }).data;
  }
  if (ext === 'xlsx') return (await readXlsxFile(file)) as unknown[][];
  throw new Error('Ese formato no se puede leer. Abrilo en Excel y guardalo como .xlsx o .csv.');
}
