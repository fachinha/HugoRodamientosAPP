/** Papel de la ticketera. El largo se calcula recién al imprimir, con el contenido ya armado. */
export const TICKET_PAGE_AUTO = 'size: 80mm auto';

const MARGINS_MM = 4;
/** Aire para que el redondeo no mande el último renglón a una segunda hoja. */
const SLACK_MM = 4;
/** Más corto que ancho, Chrome lo toma como hoja apaisada y lo imprime de costado. */
const MIN_MM = 82;

export const ticketPageSize = (contentMm: number): string =>
  `size: 80mm ${Math.max(MIN_MM, Math.ceil(contentMm + MARGINS_MM + SLACK_MM))}mm`;
