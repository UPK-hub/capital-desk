/**
 * Genera el listado de videos que se propone eliminar del servidor, con la
 * evidencia de que cada uno ya está bajo custodia del cliente en su OneDrive.
 *
 * Es el soporte para que CapitalBus apruebe por escrito la liberación de disco:
 * no se borra nada aquí, solo se produce el Excel.
 *
 *   npm run videos:listar-purga -- --dias 45
 *   npm run videos:listar-purga -- --antes 2026-10-14
 *   npm run videos:listar-purga -- --dias 45 --incluir-no-replicados
 *
 * El archivo queda en exports/ con la fecha en el nombre.
 *
 * Mismo criterio que la purga (scripts/purgar-videos.ts): solo adjuntos de tipo
 * VIDEO de las solicitudes de descarga, activos y anteriores al corte. El botón
 * de pánico vive en otras tablas y en otros servidores, y no entra aquí.
 */
import "./cargar-env";
import path from "node:path";
import fs from "node:fs/promises";
import ExcelJS from "exceljs";
import { prisma } from "@/lib/prisma";
import { OneDriveSyncStatus, VideoAttachmentKind } from "@prisma/client";

const GB = 1024 * 1024 * 1024;
const gb = (bytes: number) => Number((bytes / GB).toFixed(2));
const mes = (d: Date) => d.toISOString().slice(0, 7);

function arg(flag: string): string | null {
  const i = process.argv.indexOf(flag);
  return i >= 0 ? String(process.argv[i + 1] ?? "") : null;
}

function fechaCO(d: Date | null | undefined): string {
  if (!d) return "";
  return new Intl.DateTimeFormat("es-CO", {
    timeZone: "America/Bogota",
    dateStyle: "short",
    timeStyle: "short",
  }).format(d);
}

async function main() {
  const incluirNoReplicados = process.argv.includes("--incluir-no-replicados");
  const antesRaw = arg("--antes");
  const diasRaw = arg("--dias");

  let cutoff: Date;
  let retencionDias: number | null = null;

  if (diasRaw) {
    retencionDias = Number(diasRaw);
    if (!Number.isFinite(retencionDias) || retencionDias <= 0) {
      console.error(`Días inválidos: ${diasRaw}. Ejemplo: --dias 45`);
      process.exit(1);
    }
    cutoff = new Date(Date.now() - retencionDias * 24 * 60 * 60 * 1000);
  } else if (antesRaw) {
    cutoff = new Date(`${antesRaw}T00:00:00.000Z`);
    if (Number.isNaN(cutoff.getTime())) {
      console.error(`Fecha inválida: ${antesRaw}. Usa el formato AAAA-MM-DD.`);
      process.exit(1);
    }
  } else {
    console.error("Falta el corte. Usa --dias 45 o --antes 2026-10-14.");
    process.exit(1);
  }

  const baseWhere = {
    kind: VideoAttachmentKind.VIDEO,
    active: true,
    createdAt: { lt: cutoff },
  } as const;

  const filas = await prisma.videoAttachment.findMany({
    where: incluirNoReplicados
      ? baseWhere
      : { ...baseWhere, odStatus: OneDriveSyncStatus.REPLICADO },
    select: {
      id: true,
      camera: true,
      filePath: true,
      originalName: true,
      size: true,
      createdAt: true,
      odStatus: true,
      odPath: true,
      odWebUrl: true,
      odSyncedAt: true,
      request: {
        select: {
          requesterName: true,
          eventStart: true,
          eventEnd: true,
          case: {
            select: {
              caseNo: true,
              title: true,
              bus: { select: { code: true, plate: true } },
            },
          },
        },
      },
    },
    orderBy: { createdAt: "asc" },
  });

  if (filas.length === 0) {
    console.log("No hay videos que cumplan el criterio. No se generó ningún archivo.");
    return;
  }

  const totalBytes = filas.reduce((a, f) => a + (f.size ?? 0), 0);
  const replicados = filas.filter((f) => f.odStatus === OneDriveSyncStatus.REPLICADO).length;

  // Resumen por mes de subida.
  const porMes = new Map<string, { n: number; bytes: number }>();
  for (const f of filas) {
    const k = mes(f.createdAt);
    const acc = porMes.get(k) ?? { n: 0, bytes: 0 };
    acc.n += 1;
    acc.bytes += f.size ?? 0;
    porMes.set(k, acc);
  }

  const libro = new ExcelJS.Workbook();
  libro.creator = "Capital Desk";
  libro.created = new Date();

  // ---------- Hoja 1: resumen ----------
  const h1 = libro.addWorksheet("Resumen");
  h1.columns = [{ width: 46 }, { width: 26 }];

  const titulo = h1.addRow(["Liberación de espacio en el servidor de la mesa", ""]);
  titulo.font = { bold: true, size: 14 };
  h1.addRow([]);

  const meta: Array<[string, string | number]> = [
    ["Fecha del listado", fechaCO(new Date())],
    [
      "Criterio",
      retencionDias
        ? `Videos con más de ${retencionDias} días en el servidor`
        : `Videos subidos antes del ${cutoff.toISOString().slice(0, 10)}`,
    ],
    ["Fecha de corte", cutoff.toISOString().slice(0, 10)],
    ["Videos propuestos para eliminar", filas.length],
    ["Espacio que se libera (GB)", gb(totalBytes)],
    ["Confirmados en el OneDrive de CapitalBus", `${replicados} de ${filas.length}`],
    ["Cuenta de destino", "videos_capitaldesk@capitalbus.co"],
  ];
  for (const [k, v] of meta) {
    const r = h1.addRow([k, v]);
    r.getCell(1).font = { bold: true };
  }

  h1.addRow([]);
  const nota = h1.addRow([
    "Qué se elimina: únicamente el archivo de video guardado en el servidor de la mesa. " +
      "La copia en el OneDrive de CapitalBus se conserva, y en Capital Desk queda el registro " +
      "completo de la solicitud (caso, bus, cámara, fecha, tamaño y quién la cargó). " +
      "Los videos del botón de pánico no están incluidos: se almacenan en otros servidores " +
      "y tienen su propia retención de 5 años.",
    "",
  ]);
  nota.getCell(1).alignment = { wrapText: true, vertical: "top" };
  nota.height = 64;

  h1.addRow([]);
  const cabMes = h1.addRow(["Mes de la solicitud", "Archivos", "GB"]);
  cabMes.font = { bold: true };
  for (const k of [...porMes.keys()].sort()) {
    const v = porMes.get(k)!;
    h1.addRow([k, v.n, gb(v.bytes)]);
  }
  const totalRow = h1.addRow(["Total", filas.length, gb(totalBytes)]);
  totalRow.font = { bold: true };

  // ---------- Hoja 2: detalle ----------
  const h2 = libro.addWorksheet("Detalle");
  h2.columns = [
    { header: "Caso", key: "caso", width: 12 },
    { header: "Bus", key: "bus", width: 12 },
    { header: "Placa", key: "placa", width: 12 },
    { header: "Cámara", key: "camara", width: 12 },
    { header: "Asunto de la solicitud", key: "titulo", width: 42 },
    { header: "Solicitante", key: "solicitante", width: 24 },
    { header: "Inicio del evento", key: "inicio", width: 18 },
    { header: "Fin del evento", key: "fin", width: 18 },
    { header: "Cargado el", key: "cargado", width: 18 },
    { header: "Archivo", key: "archivo", width: 40 },
    { header: "Tamaño (GB)", key: "tamano", width: 13 },
    { header: "Estado de la réplica", key: "estado", width: 20 },
    { header: "Replicado el", key: "replicado", width: 18 },
    { header: "Ruta en el OneDrive del cliente", key: "ruta", width: 60 },
  ];
  h2.getRow(1).font = { bold: true };
  h2.views = [{ state: "frozen", ySplit: 1 }];

  for (const f of filas) {
    const c = f.request?.case;
    h2.addRow({
      caso: c?.caseNo ?? "",
      bus: c?.bus?.code ?? "",
      placa: c?.bus?.plate ?? "",
      camara: f.camera ?? "",
      titulo: c?.title ?? "",
      solicitante: f.request?.requesterName ?? "",
      inicio: fechaCO(f.request?.eventStart),
      fin: fechaCO(f.request?.eventEnd),
      cargado: fechaCO(f.createdAt),
      archivo: f.originalName ?? path.basename(f.filePath),
      tamano: gb(f.size ?? 0),
      estado: f.odStatus ?? "sin estado",
      replicado: fechaCO(f.odSyncedAt),
      ruta: f.odPath ?? "",
    });
  }

  h2.autoFilter = { from: "A1", to: "N1" };

  const carpeta = path.join(process.cwd(), "exports");
  await fs.mkdir(carpeta, { recursive: true });
  const nombre = `videos-propuestos-para-eliminar-${new Date().toISOString().slice(0, 10)}.xlsx`;
  const destino = path.join(carpeta, nombre);
  await libro.xlsx.writeFile(destino);

  console.log("\n=== Listado para aprobación del cliente ===");
  console.log(`Corte:        ${cutoff.toISOString().slice(0, 10)}${retencionDias ? ` (${retencionDias} días)` : ""}`);
  console.log(`Videos:       ${filas.length}`);
  console.log(`Espacio:      ${gb(totalBytes)} GB`);
  console.log(`Replicados:   ${replicados} de ${filas.length}`);
  console.log(`\nArchivo generado:\n  ${destino}\n`);
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
