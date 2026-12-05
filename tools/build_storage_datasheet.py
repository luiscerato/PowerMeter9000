from pathlib import Path
from xml.sax.saxutils import escape

from reportlab.lib import colors
from reportlab.lib.enums import TA_CENTER, TA_LEFT
from reportlab.lib.pagesizes import A4, landscape
from reportlab.lib.styles import ParagraphStyle, getSampleStyleSheet
from reportlab.lib.units import mm
from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.ttfonts import TTFont
from reportlab.platypus import (
    Flowable,
    PageBreak,
    Paragraph,
    SimpleDocTemplate,
    Spacer,
    Table,
    TableStyle,
)


root = Path(__file__).resolve().parents[1]
outputPath = root / "output" / "pdf" / "PowerMeter9000_NAND_storage_formats.pdf"
pageSize = landscape(A4)
ink = colors.HexColor("#18343A")
teal = colors.HexColor("#197A78")
tealLight = colors.HexColor("#E7F2F0")
paper = colors.HexColor("#F5F8F7")
muted = colors.HexColor("#5D7073")
line = colors.HexColor("#D7E1DF")
warn = colors.HexColor("#A35C18")


def registerFonts():
    """Registra fuentes TrueType; fontDir es la carpeta de fuentes de Windows."""
    fontDir = Path("C:/Windows/Fonts")
    regular = fontDir / "arial.ttf"
    bold = fontDir / "arialbd.ttf"
    if regular.exists() and bold.exists():
        pdfmetrics.registerFont(TTFont("PMBody", str(regular)))
        pdfmetrics.registerFont(TTFont("PMBold", str(bold)))
        return "PMBody", "PMBold"
    return "Helvetica", "Helvetica-Bold"


bodyFont, boldFont = registerFonts()
styles = getSampleStyleSheet()
styles.add(ParagraphStyle(
    name="PMTitle", fontName=boldFont, fontSize=24, leading=28,
    textColor=ink, spaceAfter=5 * mm,
))
styles.add(ParagraphStyle(
    name="PMSubtitle", fontName=bodyFont, fontSize=11, leading=15,
    textColor=muted, spaceAfter=5 * mm,
))
styles.add(ParagraphStyle(
    name="PMH1", fontName=boldFont, fontSize=17, leading=20,
    textColor=ink, spaceAfter=3 * mm,
))
styles.add(ParagraphStyle(
    name="PMH2", fontName=boldFont, fontSize=10, leading=13,
    textColor=teal, spaceBefore=2 * mm, spaceAfter=1.5 * mm,
))
styles.add(ParagraphStyle(
    name="PMBodyText", fontName=bodyFont, fontSize=8.4, leading=11,
    textColor=ink, spaceAfter=2 * mm,
))
styles.add(ParagraphStyle(
    name="PMSmall", fontName=bodyFont, fontSize=7.3, leading=9.2,
    textColor=muted, spaceAfter=1.2 * mm,
))
styles.add(ParagraphStyle(
    name="PMCell", fontName=bodyFont, fontSize=7.1, leading=8.6,
    textColor=ink,
))
styles.add(ParagraphStyle(
    name="PMCellSmall", fontName=bodyFont, fontSize=6.7, leading=8,
    textColor=ink,
))
styles.add(ParagraphStyle(
    name="PMCellHead", fontName=boldFont, fontSize=7.1, leading=8.5,
    textColor=colors.white,
))
styles.add(ParagraphStyle(
    name="PMCardHead", fontName=boldFont, fontSize=9, leading=12,
    textColor=ink, alignment=TA_CENTER,
))
styles.add(ParagraphStyle(
    name="PMCardBody", fontName=bodyFont, fontSize=7.7, leading=10,
    textColor=muted, alignment=TA_CENTER,
))


def p(text, style="PMBodyText"):
    """Crea un párrafo con el estilo indicado; text puede incluir marcado ReportLab."""
    return Paragraph(text, styles[style])


def makeTable(headers, rows, widths, compact=False):
    """Construye una tabla legible; headers, rows y widths definen columnas y proporciones."""
    cellStyle = "PMCellSmall" if compact else "PMCell"
    cellPadding = 1.8 if compact else 3
    data = [[p(str(value), "PMCellHead") for value in headers]]
    data.extend([[p(str(value), cellStyle) for value in row] for row in rows])
    table = Table(data, colWidths=widths, repeatRows=1, hAlign="LEFT")
    table.setStyle(TableStyle([
        ("BACKGROUND", (0, 0), (-1, 0), ink),
        ("GRID", (0, 0), (-1, -1), 0.35, line),
        ("VALIGN", (0, 0), (-1, -1), "TOP"),
        ("LEFTPADDING", (0, 0), (-1, -1), 4),
        ("RIGHTPADDING", (0, 0), (-1, -1), 4),
        ("TOPPADDING", (0, 0), (-1, -1), cellPadding),
        ("BOTTOMPADDING", (0, 0), (-1, -1), cellPadding),
        ("ROWBACKGROUNDS", (0, 1), (-1, -1), [colors.white, paper]),
    ]))
    return table


class nandMap(Flowable):
    """Dibuja la división física; width y height son el tamaño asignado por la página."""
    regions = [
        (16, colors.HexColor("#526B70")),
        (1536, colors.HexColor("#4D9A93")),
        (320, colors.HexColor("#D39B36")),
        (48, colors.HexColor("#D35E56")),
        (80, colors.HexColor("#617DAD")),
        (24, colors.HexColor("#78A86C")),
        (24, colors.HexColor("#9B7DB0")),
    ]

    def __init__(self, width, height=16):
        """Inicializa el diagrama; width y height son dimensiones de dibujo en puntos."""
        super().__init__()
        self.width = width
        self.height = height

    def draw(self):
        """Traza cada región a escala; los colores siguen la tabla de particiones."""
        x = 0
        total = sum(count for count, _ in self.regions)
        for count, color in self.regions:
            partWidth = self.width * count / total
            self.canv.setFillColor(color)
            self.canv.rect(x, 0, partWidth, self.height, stroke=0, fill=1)
            x += partWidth


def drawPageChrome(canvas, document):
    """Dibuja encabezado y pie; canvas y document son el lienzo y el documento activo."""
    canvas.saveState()
    width, height = pageSize
    canvas.setStrokeColor(line)
    canvas.setLineWidth(0.6)
    canvas.line(14 * mm, height - 11 * mm, width - 14 * mm, height - 11 * mm)
    canvas.setFont(boldFont, 7)
    canvas.setFillColor(teal)
    canvas.drawString(14 * mm, height - 8 * mm, "POWER METER ADE9000  /  NAND FORMAT REFERENCE")
    canvas.setFont(bodyFont, 7)
    canvas.setFillColor(muted)
    canvas.drawString(14 * mm, 7 * mm, "Código inspeccionado: 25 nov 2026  |  Capacidades nominales, sujetas a bloques NAND defectuosos")
    canvas.drawRightString(width - 14 * mm, 7 * mm, f"{document.page}")
    canvas.restoreState()


def addSection(story, title, intro=None):
    """Añade título de página y bajada opcional; story recibe la secuencia de elementos."""
    story.append(p(title, "PMH1"))
    if intro:
        story.append(p(intro, "PMSmall"))


def buildPdf():
    """Genera el datasheet completo; outputPath define el PDF de salida del proyecto."""
    outputPath.parent.mkdir(parents=True, exist_ok=True)
    story = []
    usableWidth = pageSize[0] - 28 * mm

    story.extend([
        Spacer(1, 9 * mm),
        p("Mapa de almacenamiento Flash", "PMTitle"),
        p("Power Meter ADE9000 - formatos binarios de la NAND", "PMSubtitle"),
        p("Guía de lectura física y lógica: mapa de particiones, páginas, campos, versiones heredadas, integridad y límites de capacidad.", "PMBodyText"),
        Spacer(1, 2 * mm),
        nandMap(usableWidth, 20),
        Spacer(1, 2 * mm),
        p("Mapa proporcional de bloques físicos, bloques 0 a 2047", "PMSmall"),
        makeTable(
            ["Región", "Bloques", "Capacidad nominal", "Uso"],
            [
                ["Metadata", "0-15 (16)", "2 MiB", "Dos copias válidas; reserva para metadata y bloques no utilizables."],
                ["Histórico", "16-1551 (1536)", "192 MiB", "Páginas de mediciones periódicas."],
                ["Wave", "1552-1871 (320)", "40 MiB", "Oscilografías v2/v1 en anillo."],
                ["FAST / Grid", "1872-1919 (48)", "6 MiB", "Eventos, muestras rápidas y enlaces Wave."],
                ["Logger", "1920-1999 (80)", "10 MiB", "Cabeceras de bloque y páginas de registros."],
                ["WebFS A", "2000-2023 (24)", "3 MiB", "Imagen web y página de commit."],
                ["WebFS B", "2024-2047 (24)", "3 MiB", "Imagen web alternativa para actualización A/B."],
            ],
            [76, 102, 90, usableWidth - 268],
            compact=True,
        ),
        Spacer(1, 3 * mm),
        p("Lectura rápida", "PMH2"),
        makeTable(
            ["NAND", "Página", "Bloque de borrado", "Importante"],
            [["W25N02KV detectada", "2048 bytes de datos + 128 bytes spare", "64 páginas = 128 KiB", "El mapa es nominal. ECC y bad-block handling excluyen bloques no utilizables."]],
            [usableWidth * .2, usableWidth * .25, usableWidth * .22, usableWidth * .33],
            compact=True,
        ),
        Spacer(1, 3 * mm),
        p("Alcance", "PMH2"),
        p("Este documento describe el formato que el firmware actual escribe y las versiones anteriores que todavía lee. No mide el contenido presente en una placa concreta. La Flash interna del ESP32/NVS se distingue de esta NAND externa y se resume al final.", "PMBodyText"),
        PageBreak(),
    ])

    addSection(story, "1. Geometría y reparto de NAND", "Direcciones expresadas como bloques físicos NAND. Cada región lógica salta bloques marcados como defectuosos.")
    story.extend([
        p("La geometría reportada para W25N02KV es 2048 bloques x 64 páginas x 2048 bytes de datos: 268.435.456 bytes (256 MiB). Cada página tiene además 128 bytes spare; ese espacio no se incluye en la capacidad de usuario y queda bajo control del driver/ECC.", "PMBodyText"),
        nandMap(usableWidth, 18),
        Spacer(1, 2 * mm),
        makeTable(
            ["Partición lógica", "Inicio", "Bloques", "Capacidad sin bad blocks", "Detalle de submapa"],
            [
                ["Metadata", "0", "16", "2 MiB", "El firmware reserva toda la ventana inicial; escribe dos copias válidas en bloques utilizables."],
                ["History", "16", "1536", "192 MiB", "Anillo de páginas de 2 KiB; una muestra por periodo fijo y esquema configurable."],
                ["Wave", "1552", "320", "40 MiB", "Dos slots de 64 KiB por bloque para v2; una v1 ocupa el bloque completo."],
                ["Grid / FAST", "1872", "48", "6 MiB", "Cada captura ocupa de 3 a 5 páginas contiguas y no cruza un bloque."],
                ["Diagnostics total", "1920", "128", "16 MiB", "Se divide 80 bloques Logger + 24 WebFS A + 24 WebFS B."],
                ["WebFS A / B", "2000 / 2024", "24 + 24", "3 MiB por banco", "Cada imagen deja una página física para commit; capacidad de imagen = páginas utilizables menos una."],
            ],
            [100, 55, 62, 124, usableWidth - 341],
        ),
        p("Bad blocks y capacidad efectiva", "PMH2"),
        p("Las cantidades anteriores son máximos teóricos. El mapa de bloques utilizables se guarda en metadata; los stores saltan esos bloques al recorrer el anillo. El estado real se consulta en métricas de almacenamiento y puede ser menor que el nominal.", "PMBodyText"),
        p("Comportamiento de borrado actual", "PMH2"),
        p("El formateo global borra toda la NAND y recrea metadata. El firmware también permite solicitar formato por partición. La intención acordada de coordinar FAST y Wave en un futuro formato no está implementada en este código y no se asume aquí.", "PMBodyText"),
        PageBreak(),
    ])

    addSection(story, "2. Metadata de NAND", "Dos páginas de metadata permiten montar el mapa y recuperar bloques utilizables al reiniciar.")
    story.extend([
        p("La metadata ocupa la página 0 de bloques reservados dentro de 0-15. Durante el formato se escriben dos copias válidas en bloques utilizables; el montaje elige la secuencia más nueva. El resto de la página se deja en 0xFF.", "PMBodyText"),
        makeTable(
            ["Offset", "Bytes", "Campo", "Interpretación"],
            [
                ["0x000", "4", "magic", "0x54534D50; bytes little-endian: PMST."],
                ["0x004", "1", "version", "Versión de metadata: 1."],
                ["0x005", "1", "state", "0 notDetected, 1 unformatted, 2 formatting, 3 ready, 4 formatError."],
                ["0x006", "2", "headerSize", "Tamaño de la estructura: 40 bytes."],
                ["0x008", "2", "nandBlockCount", "Geometría validada contra la NAND detectada."],
                ["0x00A", "2", "pageDataSize", "Bytes de datos por página; 2048."],
                ["0x00C", "4", "sequence", "Secuencia de copia para seleccionar la más nueva."],
                ["0x010", "16", "layout", "Cuatro pares {startBlock, blockCount}: History, Wave, Grid, Diagnostics."],
                ["0x020", "2", "bitmapBytes", "Longitud del bitmap; 256 bytes para 2048 bloques."],
                ["0x022", "2", "reserved", "Reservado."],
                ["0x024", "4", "crc32", "CRC-32 IEEE. Se excluye este campo del cálculo."],
                ["0x028", "256", "usableBlockBitmap", "Un bit por bloque físico; 1 indica utilizable."],
                ["0x128", "resto", "relleno", "0xFF hasta el final de la página."],
            ],
            [58, 52, 148, usableWidth - 258],
        ),
        p("Cobertura del CRC", "PMH2"),
        p("CRC-32 IEEE sobre los primeros 36 bytes de cabecera (sin el campo crc32) concatenados con el bitmap. Los campos de estructura están empaquetados y escritos little-endian por el ESP32.", "PMBodyText"),
        p("Fuente de verdad", "PMH2"),
        p("El layout inicial se propone en StorageManager::buildDefaultLayout. Metadata contiene los límites configurados; el bitmap se genera durante el escaneo de formato y se vuelve a cargar al montar.", "PMBodyText"),
        PageBreak(),
    ])

    addSection(story, "3. FAST / Grid v5: raíz y datos", "La raíz abre el evento. Las páginas siguientes extienden la línea temporal con transiciones, muestras y enlaces a Wave.")
    story.extend([
        p("Una captura ocupa de 3 a 5 páginas físicas consecutivas, todas dentro de un mismo bloque. La página raíz conserva 112 muestras previas como máximo. Cada continuación admite 117 muestras posteriores y hasta 12 transiciones.", "PMBodyText"),
        p("Página raíz v5 - offsets fijos de cabecera", "PMH2"),
        makeTable(
            ["Offset", "Bytes", "Campo", "Formato / escala"],
            [
                ["0x000", "1", "formatVersion", "5."],
                ["0x001", "4", "eventId", "Identificador de captura."],
                ["0x005", "4", "unixSeconds", "Segundos Unix del instante raíz."],
                ["0x009", "2", "fraction100Us", "Fracción en unidades de 100 microsegundos."],
                ["0x00B", "2", "subjectAndStates", "Sujeto, estado previo/actual o tipo de evento puntual."],
                ["0x00D", "1", "timeStatus", "Banderas descritas en la página siguiente."],
                ["0x00E", "4", "previousStateDuration10Ms", "Duración anterior en unidades de 10 ms."],
                ["0x012", "2", "previousVoltage", "Centésimas de voltio; 0xFFFF = no disponible."],
                ["0x014", "2", "currentVoltage", "Centésimas de voltio; 0xFFFF = no disponible."],
                ["0x016", "4", "firstSampleOffsetUs", "Offset de primera muestra respecto de raíz, en microsegundos."],
                ["0x01A", "1", "sampleCount", "Cantidad de muestras en la raíz; máximo 112."],
                ["0x01B", "1", "pageCount", "Longitud total de captura: 3 a 5 páginas."],
                ["0x01C", "2", "headerCrc16", "CRC-16/CCITT-FALSE sobre offsets 0x000-0x01B."],
            ],
            [60, 50, 160, usableWidth - 270],
            compact=True,
        ),
        p("Contenido variable de la página raíz", "PMH2"),
        makeTable(
            ["Offset / rango máximo", "Bytes", "Contenido"],
            [
                ["0x01E", "48", "SettingsSnapshot: umbrales, confirmaciones, opciones y ventana de captura."],
                ["0x04E", "156", "MeterSnapshot: tensiones/corrientes RSTN, potencias por fase y totales, FP, frecuencia y energía."],
                ["0x0EA", "16 x sampleCount", "Muestras FAST. Cada muestra: timestamp de 100 us + ocho canales empaquetados de 14 bits."],
                ["0x0EA + 16 x sampleCount", "20", "WaveRefs: epoch de 64 bits + dos referencias {waveId, timing}."],
                ["Después de WaveRefs", "2", "CRC-16 del cuerpo, desde SettingsSnapshot hasta el final de WaveRefs."],
            ],
            [160, 95, usableWidth - 255],
            compact=True,
        ),
        p("Con 112 muestras, WaveRefs empiezan en 0x7EA y el CRC de cuerpo ocupa 0x7FE-0x7FF. Con menos muestras, los offsets de referencias y CRC se desplazan junto con el contenido.", "PMSmall"),
        PageBreak(),
    ])

    addSection(story, "4. FAST v5: snapshots campo por campo", "SettingsSnapshot y MeterSnapshot empiezan en offsets absolutos 0x01E y 0x04E de la página raíz.")
    settingsRows = [
        ["0", "6", "lowVoltage[3]", "3 fases, uint16 x0,1 V."],
        ["6", "6", "highVoltage[3]", "3 fases, uint16 x0,1 V."],
        ["12", "2", "noVoltage", "Umbral de ausencia, x0,1 V."],
        ["14", "2", "hysteresis", "Histéresis común, x0,1 V."],
        ["16", "2", "lossConfirm10Ms", "Confirmación de pérdida, pasos de 10 ms."],
        ["18", "2", "recoveryConfirm10Ms", "Confirmación de recuperación, pasos de 10 ms."],
        ["20", "2", "pointLimit10Ms", "Límite de captura puntual, pasos de 10 ms."],
        ["22", "2", "overCurrent", "Umbral de corriente, x0,1 A."],
        ["24", "2", "currentHysteresis", "Histéresis de corriente, x0,01 A."],
        ["26", "1", "dipConfirm10Ms", "Confirmación DIP, pasos de 10 ms."],
        ["27", "1", "swellConfirm10Ms", "Confirmación swell, pasos de 10 ms."],
        ["28", "1", "overCurrentConfirm10Ms", "Confirmación de sobrecorriente, pasos de 10 ms."],
        ["29", "1", "flags", "bits 0 DIP, 1 swell, 2 sobrecorriente, 3 neutro; bit 5 redondeo; bit 6 saturación/valor no válido."],
        ["30", "2", "neutralHigh", "Umbral neutro, x0,1 V."],
        ["32", "2", "neutralHysteresis", "Histéresis neutro, x0,1 V."],
        ["34", "2", "neutralConfirm10Ms", "Confirmación neutro, pasos de 10 ms."],
        ["36", "2", "neutralRecovery10Ms", "Recuperación neutro, pasos de 10 ms."],
        ["38", "2", "preSamples", "Muestras previas; normalmente 112."],
        ["40", "2", "postSamples", "Muestras posteriores en unidades de 10 ms; normalmente 100."],
        ["42", "1", "capturePages", "Máximo de páginas configurado; normalmente 5."],
        ["43", "1", "reservedPages", "Reservado."],
        ["44", "2", "window10Ms", "Ventana en unidades de 10 ms; normalmente 580 = 5,8 s."],
        ["46", "2", "reserved", "Reservado; en eventos de arranque puede contener marca 0xB000 + reset reason."],
    ]
    meterRows = [
        ["0", "16", "voltage[4]", "R, S, T, N; float32 en V RMS."],
        ["16", "16", "current[4]", "R, S, T, N; float32 en A RMS."],
        ["32", "12", "activePower[3]", "Potencia activa por fase; float32 en W."],
        ["44", "12", "reactivePower[3]", "Potencia reactiva por fase; float32 en var."],
        ["56", "12", "apparentPower[3]", "Potencia aparente por fase; float32 en VA."],
        ["68", "12", "powerFactor[3]", "Factor de potencia por fase; float32."],
        ["80", "12", "totalPower[3]", "Totales P, Q, S; float32 en W, var, VA."],
        ["92", "4", "frequency", "Frecuencia media; float32 en Hz."],
        ["96", "12", "activeEnergy[3]", "Energía activa por fase; float32 en Wh."],
        ["108", "12", "reactiveEnergy[3]", "Energía reactiva por fase; float32 en varh."],
        ["120", "12", "apparentEnergy[3]", "Energía aparente por fase; float32 en VAh."],
        ["132", "24", "totalEnergy[3]", "Totales P, Q, S; double64 en Wh, varh, VAh."],
    ]
    halfWidth = usableWidth / 2 - 4
    settingsTable = makeTable(
        ["Rel.", "B", "Campo", "Unidad / significado"],
        settingsRows,
        [34, 24, 105, halfWidth - 163],
        compact=True,
    )
    meterTable = makeTable(
        ["Rel.", "B", "Campo", "Unidad / significado"],
        meterRows,
        [34, 24, 105, halfWidth - 163],
        compact=True,
    )
    story.extend([
        p("Los offsets de estas tablas son relativos a cada snapshot; para obtener el offset absoluto de página, sumar 0x01E para SettingsSnapshot o 0x04E para MeterSnapshot. Los float/double son IEEE-754 little-endian del ESP32.", "PMSmall"),
        Table([[settingsTable, meterTable]], colWidths=[halfWidth, halfWidth], hAlign="LEFT"),
        Spacer(1, 2 * mm),
        p("Los valores guardan una instantánea del primer candidato confirmado, no una serie temporal de las mediciones. La evolución rápida está en las muestras FAST de 16 bytes y su timestamp monotónico.", "PMBodyText"),
        PageBreak(),
    ])

    addSection(story, "5. FAST / Grid v5: continuaciones y semántica", "Los bloques de muestras tienen longitud variable; los encabezados y registros de transición mantienen offsets fijos.")
    story.extend([
        makeTable(
            ["Offset", "Bytes", "Campo", "Descripción"],
            [
                ["0x000", "4", "eventId", "Debe coincidir con la raíz."],
                ["0x004", "1", "pageIndex", "Índice 1 a 4 dentro de la captura."],
                ["0x005", "1", "pageCount", "Cantidad total de páginas del evento."],
                ["0x006", "1", "sampleCount", "Muestras posteriores; máximo 117 por página."],
                ["0x007", "1", "transitionCount", "Bits 0-5: cantidad (0-12); bit 6: Wave tardía; bit 7: registros omitidos."],
                ["0x008", "2", "pageCrc16", "CRC-16 con este campo puesto en cero; cubre los bytes usados hasta WaveRefs."],
                ["0x00A", "12 x 12", "Transition[12]", "Área reservada para hasta 12 transiciones; cada registro mide 12 bytes."],
                ["0x09A", "16 x sampleCount", "Muestras FAST", "Hasta 117 muestras posteriores."],
                ["Después de muestras", "20", "WaveRefs", "Epoch + hasta dos enlaces directos; offsets dinámicos."],
                ["Final de página", "2", "Sin uso", "Permanece fuera del CRC; la escritura física programa 2 KiB."],
            ],
            [60, 58, 160, usableWidth - 278],
            compact=True,
        ),
        p("Cada Transition (12 bytes)", "PMH2"),
        makeTable(
            ["Offset relativo", "Bytes", "Campo", "Descripción"],
            [
                ["0", "2", "offsetMs", "Tiempo firmado en ms respecto de la raíz."],
                ["2", "4", "previousStateDuration10Ms", "Duración en pasos de 10 ms."],
                ["6", "2", "subjectAndStates", "Mismo empaquetado que en la raíz."],
                ["8", "2", "previousVoltage", "Centesimales de voltio; 0xFFFF = no disponible."],
                ["10", "2", "currentVoltage", "Centesimales de voltio; 0xFFFF = no disponible."],
            ],
            [120, 60, 210, usableWidth - 390],
            compact=True,
        ),
        p("Codificación compartida", "PMH2"),
        p("Sujeto (bits 0-2): R=0, S=1, T=2, N=3, red=4. Para estados, bits 3-5 y 6-8 contienen estado anterior/actual: fase unknown=0, normal=1, baja=2, alta=3, pérdida=4; red unknown=0, normal=1, anormal=2, corte=3. Evento puntual: bit 9=1, bits 10-14 tipo (dip=1, swell=2, sobrecorriente=3), bit 15 indica cierre limitado.", "PMBodyText"),
        p("timeStatus de la raíz", "PMH2"),
        p("bit 0 hora estimada; bit 1 arranque power-on; bit 2 brownout; bit 3 reinicio recuperado; bit 4 prehistoria incompleta; bit 5 muestras FAST empaquetadas; bit 6 transiciones omitidas; bit 7 captura sintética. Para arranques, SettingsSnapshot.reserved puede llevar la marca 0xB000 y el motivo de reset.", "PMBodyText"),
        p("Enlaces Wave", "PMH2"),
        p("WaveRefs mide 20 bytes: epoch uint64 + dos pares {waveId uint32, timing uint16}. timing usa pasos de 250 us con sesgo de 2048; el bit 15 marca continuación. Dos enlaces por página permiten hasta diez referencias directas por captura de cinco páginas.", "PMBodyText"),
        p("Capacidad y RAM", "PMH2"),
        p("Cada captura ocupa 3-5 páginas y admite hasta 48 transiciones (12 por continuación). Las transiciones confirmadas viven en la captura RAM y se asignan a una continuación aún no enviada. La cola de ocho guarda candidatos diferidos fuera de la ventana activa; no es el buffer entre escrituras. Si se agota el espacio, el evento se marca parcial cuando aún puede persistirse esa marca.", "PMSmall"),
        PageBreak(),
    ])

    addSection(story, "6. Formatos heredados: FAST v4 e History v2", "El lector actual acepta FAST v4 y v5. History v2 también se conserva solo para lectura de páginas antiguas.")
    story.extend([
        p("La cabecera raíz y los snapshots conservan la estructura de 30 + 48 + 156 bytes. Cambian las cantidades máximas para reservar el CRC, y las continuaciones usan el diseño anterior.", "PMBodyText"),
        makeTable(
            ["Página v4", "Offset / capacidad", "Formato anterior"],
            [
                ["Raíz", "Samples desde 0x0EA", "Hasta 113 muestras de 16 bytes; CRC-16 del cuerpo inmediatamente después de las muestras. No hay WaveRefs embebidos."],
                ["Continuación", "Header 10 + transiciones 144 + samples desde 0x09A", "Hasta 118 muestras. pageCrc16 está en el header; bit 7 de transitionCount señala registros omitidos."],
                ["Transiciones", "12 por continuación", "Mismo registro de 12 bytes que v5."],
                ["Ventana", "3 a 5 páginas", "Misma unidad física de página de 2 KiB y captura dentro de un bloque."],
            ],
            [125, 230, usableWidth - 355],
        ),
        p("Muestra FAST de 16 bytes", "PMH2"),
        makeTable(
            ["Offset relativo", "Bytes", "Contenido"],
            [
                ["0", "2", "timeStamp uint16: reloj monotónico en pasos de 100 us; wrap cada 6,5536 s."],
                ["2", "14", "8 valores unsigned de 14 bits, LSB-first: VR, VS, VT, IR, IS, IT, IN, VN."],
            ],
            [120, 60, usableWidth - 180],
            compact=True,
        ),
        p("Códigos de canal", "PMH2"),
        p("Tensión: unidad 0,025 V por código. Corriente: 0,01 A por código. 0x3FFF indica valor no disponible; el rango de códigos válido es 0 a 0x3FFE. Las muestras son medidas periódicas rápidas, no la forma de onda instantánea.", "PMBodyText"),
        p("Conservación temporal", "PMH2"),
        p("FAST v4 puede seguir siendo visible mientras queden bloques del anillo que todavía no fueron sobrescritos. La compatibilidad es deliberadamente de lectura; no es una estrategia de conservar dos formatos indefinidamente. Cuando la vuelta circular los reemplace, ya no habrá páginas v4 que decodificar.", "PMBodyText"),
        p("Histórico v2 temporal: bitmap legado", "PMH2"),
        makeTable(
            ["Bits", "Campo", "Valores"],
            [
                ["0-1", "voltageMode", "0 off, 1 compact, 2 full."],
                ["2", "currentEnable", "1 incluye IR, IS, IT, IN."],
                ["3-4 / 5-6 / 7-8", "P / Q / S mode", "0 off, 1 compact total, 2 full por fase."],
                ["9 / 10 / 11", "FP / THD V / THD I", "Un bit de habilitación por grupo."],
                ["12-13", "frequencyMode", "0 off, 1 compact, 2 full."],
                ["14 / 15 / 16", "angles / battery / energy", "Un bit de habilitación por grupo."],
                ["17-19", "energyExtraMode", "Mismos modos 0-7 que v1."],
                ["20-23", "reserved", "Deben ser cero."],
            ],
            [125, 180, usableWidth - 305],
            compact=True,
        ),
        p("Este bitmap solo se decodifica al leer páginas History v2 ya existentes; el firmware escribe v1.", "PMSmall"),
        PageBreak(),
    ])

    addSection(story, "7. Wave v2: páginas de 8 kHz", "Formato actual de oscilografía: dos slots independientes de 64 KiB por bloque de borrado.")
    story.extend([
        p("Cada slot ocupa 32 páginas: 31 páginas de datos + 1 página de commit. Un bloque físico de 128 KiB contiene los slots de página 0-31 y 32-63. Cada página de datos guarda 192 muestras (24 ms a 8 kHz), siete canales signed de 12 bits empaquetados en 2016 bytes.", "PMBodyText"),
        p("Cabecera de página v2 (32 bytes)", "PMH2"),
        makeTable(
            ["Offset", "Bytes", "Campo", "Descripción"],
            [
                ["0x00", "4", "magic", "0x32564157 (bytes ASCII WAV2)."],
                ["0x04", "4", "waveId", "ID de la oscilografía."],
                ["0x08", "8", "firstUs", "Tiempo monotónico de la primera muestra, us."],
                ["0x10", "2", "firstSequence", "Secuencia de adquisición inicial."],
                ["0x12", "2", "flags", "bit 0 clipped; bit 1 gap; bit 2 timing estimado; bit 3 prehistoria incompleta."],
                ["0x14", "4", "dataCrc", "CRC-32 IEEE del payload de muestras."],
                ["0x18", "4", "headerCrc", "CRC-32 IEEE de la cabecera con este campo en cero."],
                ["0x1C", "1", "formatVersion", "2."],
                ["0x1D", "1", "pageIndex", "0 a 30 dentro del slot."],
                ["0x1E", "2", "sampleCount", "192 en una página v2 completa."],
                ["0x20", "2016", "payload", "192 x 7 x 12 bits; ocupa el resto de la página."],
            ],
            [60, 52, 150, usableWidth - 262],
            compact=True,
        ),
        p("Orden y escala de los siete canales", "PMH2"),
        p("IR, VR, IS, VS, IT, VT, IN. Son enteros signed de 12 bits, rango -2048 a 2047. Un código representa 0,1 A en corrientes o 0,25 V en tensiones. La tensión de neutro no forma parte de estos siete canales Wave.", "PMBodyText"),
        p("Tiempo", "PMH2"),
        p("Los puntos consecutivos están separados por 125 us nominales. firstUs preserva la referencia monotónica de adquisición; los flags permiten detectar gaps, timing estimado, clipping o prehistoria faltante.", "PMBodyText"),
        PageBreak(),
    ])

    addSection(story, "8. Wave v1: cabecera de paquete", "Formato legado de solo lectura. Cada paquete ocupa 4096 bytes: cabecera de 64 bytes y tres slices de 1344 bytes.")
    story.extend([
        makeTable(
            ["Offset", "Bytes", "Campo", "Interpretación"],
            [
                ["0x00", "4", "magic", "0x31564157 (bytes ASCII WAV1)."],
                ["0x04", "4", "waveId", "Identificador compartido por los 31 paquetes."],
                ["0x08", "8", "firstUs", "Tiempo monotónico de la primera muestra, us."],
                ["0x10", "8", "sliceOffsetsUs[2]", "Offsets con signo para slices 2 y 3 respecto del primer slice."],
                ["0x18", "8", "triggerUs", "Tiempo monotónico del disparo."],
                ["0x20", "4", "firstSequence", "Secuencia inicial de adquisición."],
                ["0x24", "4", "voltageStep", "Float32: escala V por código."],
                ["0x28", "4", "currentStep", "Float32: escala A por código."],
                ["0x2C", "4", "dataCrc", "CRC-32 IEEE del payload de tres slices."],
                ["0x30", "4", "headerCrc", "CRC-32 IEEE de la cabecera con este campo en cero."],
                ["0x34", "2", "sampleRate", "8000 muestras/s."],
                ["0x36", "2", "sampleCount", "384 muestras por paquete."],
                ["0x38", "1", "formatVersion", "1."],
                ["0x39", "1", "packetIndex", "Índice de paquete: 0 a 30."],
                ["0x3A", "1", "sliceMask", "7 indica que las tres slices están presentes."],
                ["0x3B", "1", "channelMask", "0x7F indica siete canales."],
                ["0x3C", "2", "flags", "Banderas heredadas de captura."],
                ["0x3E", "2", "reserved", "Reservado."],
            ],
            [60, 50, 145, usableWidth - 255],
            compact=True,
        ),
        p("Payload del paquete", "PMH2"),
        p("Empieza en 0x40. Cada slice ocupa 1344 bytes y representa 16 ms a 8 kHz; las tres slices contienen 384 muestras (48 ms). El packetHeader es packed y little-endian; los dos campos float son IEEE-754 binary32.", "PMBodyText"),
        p("Criterio de lectura heredada", "PMH2"),
        p("El lector valida magic, versión, ID, índice, 8 kHz, 384 muestras, channelMask=0x7F, sliceMask=7 y CRC de cabecera. El evento v1 completo usa 31 paquetes y dos commits duplicados en páginas 62 y 63.", "PMBodyText"),
        PageBreak(),
    ])

    addSection(story, "9. Wave: commit y ocupación v1/v2", "Los datos de Wave y su cierre validado tienen funciones distintas: payload de muestras frente a índice/referencias.")
    story.extend([
        p("Commit v2 de un slot (112 bytes, en página 31 del slot)", "PMH2"),
        makeTable(
            ["Offset", "Bytes", "Campo", "Descripción"],
            [
                ["0", "4", "magic", "0x31435657 (WVC1 little-endian)."],
                ["4", "4", "waveId", "Debe coincidir con las páginas."],
                ["8", "8", "triggerUs", "Tiempo monotónico del disparo."],
                ["16", "8", "endUs", "Fin monotónico de la última muestra persistida."],
                ["24", "1", "formatVersion", "2."],
                ["25", "1", "packetCount", "Páginas de datos escritas: 1 a 31."],
                ["26", "1", "linkCount", "Cantidad válida de event links: 1 a 4."],
                ["27", "1", "reserved", "Reservado."],
                ["28", "80", "links[4]", "Hasta cuatro pares de relación: eventId uint32, rootUs uint64, unixUs uint64."],
                ["108", "4", "crc", "CRC-32 IEEE sobre los bytes 0-107."],
            ],
            [58, 50, 150, usableWidth - 258],
            compact=True,
        ),
        p("Un slot v2 completo ocupa 31 x 2 KiB de datos más una página de cierre: 64 KiB, 744 ms de muestras. Dos slots por bloque dan capacidad nominal para 640 capturas v2 en la partición Wave (menos si existen bad blocks o datos v1). Una referencia FAST en una página identifica una Wave; el commit Wave conserva relaciones inversas con hasta cuatro eventos.", "PMBodyText"),
        p("Wave v1: 4 KiB por paquete", "PMH2"),
        makeTable(
            ["Estructura", "Offset / tamaño", "Contenido"],
            [
                ["Paquete", "4096 bytes, 2 páginas NAND", "Cabecera packetHeader de 64 bytes + tres slices de 1344 bytes (48 ms). 31 paquetes forman 1,488 s."],
                ["packetHeader", "0-63", "magic, waveId, firstUs, dos offsets de slice, triggerUs, firstSequence, voltageStep/currentStep, CRC de datos/cabecera, sampleRate, sampleCount, version, packetIndex, sliceMask, channelMask, flags, reserved."],
                ["Commit duplicado", "páginas 62 y 63", "Dos commitHeader idénticos de 112 bytes. Se exige igualdad y CRC válido para un cierre v1 completo."],
                ["Bloque", "64 páginas", "Un solo slot v1 ocupa el bloque; el segundo slot lógico no representa otra captura v1."],
            ],
            [120, 145, usableWidth - 265],
            compact=True,
        ),
        p("El lector reconoce Wave v1 y v2. Para v1 exige 31 paquetes, 8 kHz, 384 muestras por paquete, los siete canales y las tres slices. En v2 el commit admite cierres parciales con al menos una página válida.", "PMBodyText"),
        PageBreak(),
    ])

    addSection(story, "10. Histórico de mediciones", "Una página puede cambiar de tamaño de muestra según el bitmap groupConfig; al cambiar el perfil, se inicia otra página.")
    story.extend([
        p("PageHeader (20 bytes)", "PMH2"),
        makeTable(
            ["Offset", "Bytes", "Campo", "Interpretación"],
            [
                ["0", "4", "timestamp", "Unix seconds de la primera muestra."],
                ["4", "3", "sequence", "Secuencia little-endian de 24 bits."],
                ["7", "3", "groupConfig", "Bitmap de 24 bits que define grupos y tamaño de cada muestra."],
                ["10", "2", "samplePeriod", "Decisegundos; 10 equivale a 1 s."],
                ["12", "2", "sampleCount", "Cantidad de muestras válidas."],
                ["14", "1", "formatVersion", "1 al escribir; el lector también acepta la versión temporal 2."],
                ["15", "1", "pageFlags", "Reservado en el escritor actual."],
                ["16", "2", "headerCrc16", "CRC-16 sobre los primeros 16 bytes."],
                ["18", "2", "payloadCrc16", "CRC-16 sobre las muestras válidas, sin el relleno final."],
            ],
            [55, 50, 160, usableWidth - 265],
            compact=True,
        ),
        p("Payload de cada muestra v1", "PMH2"),
        p("El primer byte es status: bit 0 Wi-Fi; bit 1 MQTT; bit 2 alimentación desde batería; bit 3 cargando; bit 4 carga completa; bit 5 fault de batería; bit 6 reloj válido; bit 7 reservado. Sigue un flujo de bits LSB-first con grupos en el orden habilitado por groupConfig:", "PMBodyText"),
        makeTable(
            ["Grupo", "Codificación y escala", "Tamaño de configuración completa"],
            [
                ["Tensión RMS", "VR, VS, VT, VN: uint16 x 0,01 V. Opción full agrega V fase-fase R/S/T.", "8 o 14 bytes."],
                ["Corriente RMS", "IR, IS, IT, IN: uint18 x 0,001 A.", "9 bytes."],
                ["P / Q / S", "Modo full: tres fases (21 bits, x0,1 W/var/VA). Compact: total (24 bits, x0,1). P y Q signed.", "9 o 3 bytes por grupo, empaquetados a bits."],
                ["Factor de potencia", "Tres fases: magnitud x500, bit de signo en el campo de 10 bits.", "30 bits."],
                ["THD tensión/corriente", "Tres fases por grupo, 10 bits cada una; la unidad de origen es porcentaje.", "30 bits por grupo."],
                ["Frecuencia", "Full: uint16 x0,01 Hz. Compact: uint8 relativo a 40 Hz, resolución aproximada 0,1 Hz; 0 indica no codificado.", "16 o 8 bits."],
                ["Ángulos V", "Tres fases, uint13 x0,05 grados.", "39 bits."],
                ["Energía", "Activa por fase: uint24 x10 Wh. Extras Q/S según energy mode: total x100 varh/VAh o fase x10 varh/VAh.", "24 bits por valor."],
                ["Batería", "VBAT 7b x0,02 V desde 2,304 V; VBUS 7b x0,1 V desde 2,6 V; carga 7b x0,05 A; nivel 3b, 7 = ausente.", "24 bits."],
            ],
            [112, 390, usableWidth - 502],
            compact=True,
        ),
        p("Bitmap groupConfig v1", "PMH2"),
        p("bit 0 tensión full; bits 1-2 P; 3-4 Q; 5-6 S; bit 7 FP; 8 THD V; 9 THD I; bits 10-11 frecuencia; bit 12 ángulos; 13 batería; 14 energía; bits 15-17 energy extras. Modos de potencia/frecuencia: 0 off, 1 compact, 2 full. La muestra estándar ocupa 52 bytes (39 muestras por página); máximo validado 97 bytes por muestra.", "PMBodyText"),
        p("Compatibilidad histórica", "PMH2"),
        p("V1 es el formato que se escribe. El lector conserva v2 temporal para páginas ya existentes; consultar el bitmap legado de la sección 6, sin interpretarlo con las posiciones de v1.", "PMBodyText"),
        PageBreak(),
    ])

    addSection(story, "11. Logger de diagnóstico", "Anillo de 80 bloques dentro de la región de 16 MiB compartida con los dos bancos WebFS.")
    story.extend([
        p("Cada bloque comienza en página 0 con una cabecera y un diccionario de módulos. Las páginas 1-63 llevan registros variables. El payload admite 2016 bytes por página; la ventana reciente en RAM es una caché separada. La página se cierra cuando vence el plazo o se llena y el anillo avanza por bloques utilizables.", "PMBodyText"),
        p("Cabecera de bloque (página 0)", "PMH2"),
        makeTable(
            ["Offset", "Bytes", "Campo", "Descripción"],
            [
                ["0", "4", "magic", "'DLOG' en bytes little-endian."],
                ["4", "1", "formatVersion", "1."],
                ["5", "1", "moduleCount", "Cantidad de entradas del diccionario."],
                ["6", "2", "headerBytes", "20 + 20 x moduleCount."],
                ["8", "4", "blockSequence", "Secuencia del bloque."],
                ["12", "4", "pageSequence", "Secuencia inicial de página del bloque."],
                ["16", "4", "crc32", "CRC-32 sobre bytes 0-15 y diccionario desde offset 20."],
                ["20", "20 c/u", "module dictionary", "moduleId uint32 + nombre ASCII de 16 bytes."],
            ],
            [55, 60, 145, usableWidth - 260],
            compact=True,
        ),
        p("Cabecera de página de logs (32 bytes)", "PMH2"),
        makeTable(
            ["Offset", "Bytes", "Campo", "Descripción"],
            [
                ["0", "4", "magic", "'DPAG'."],
                ["4", "1", "version", "1."],
                ["5", "1", "headerSize", "32."],
                ["6", "2", "recordCount", "Cantidad de registros en el payload."],
                ["8", "4", "pageSequence", "Secuencia de página."],
                ["12", "4", "bootId", "Identificador aleatorio de arranque."],
                ["16", "2", "usedBytes", "Longitud válida del payload posterior a la cabecera."],
                ["18", "2", "timeUnit", "1 en páginas nuevas: timestamps de registros en microsegundos."],
                ["20", "8", "firstUnixMs", "Hora Unix inicial de página, en milisegundos."],
                ["28", "4", "crc32", "CRC-32 sobre bytes 0-27 y payload utilizado."],
            ],
            [55, 60, 145, usableWidth - 260],
            compact=True,
        ),
        p("Registro variable", "PMH2"),
        makeTable(
            ["Offset", "Bytes", "Campo", "Interpretación"],
            [
                ["0", "2", "length", "Tamaño total del registro, incluida la cabecera."],
                ["2", "4", "moduleId", "ID relacionado con el diccionario del bloque."],
                ["6", "1", "level", "0 none, 1 error, 2 warning, 3 info, 4 verbose, 5 debug."],
                ["7", "1", "flags", "bit 0 hasMore; bit 1 truncated; bit 2 utcValid."],
                ["8", "1", "partIndex", "Índice de fragmento del mensaje."],
                ["9", "2", "sourceLine", "Línea de origen del log."],
                ["11", "8", "uptimeUs", "Uptime en microsegundos."],
                ["19", "8", "unixUs", "Tiempo Unix en microsegundos."],
                ["27", "variable", "text", "Texto UTF-8, hasta 80 bytes."],
            ],
            [55, 55, 140, usableWidth - 250],
            compact=True,
        ),
        p("El registro binario mide 27 bytes fijos más el texto; no tiene el mismo tamaño que el struct usado en RAM.", "PMSmall"),
        PageBreak(),
    ])

    addSection(story, "12. WebFS A/B", "La región de 6 MiB se divide en dos bancos independientes para publicar una imagen sin reemplazar primero la activa.")
    story.extend([
        p("ImageHeader (64 bytes, inicio de imagen)", "PMH2"),
        makeTable(
            ["Offset", "Bytes", "Campo", "Descripción"],
            [
                ["0", "4", "magic", "'FS32'."],
                ["4", "2", "formatVersion", "1."],
                ["6", "2", "fileEntrySize", "128 bytes."],
                ["8", "4", "imageSize", "Tamaño total, múltiplo de 2048."],
                ["12", "2", "fileCount", "Cantidad de entradas."],
                ["14", "2", "reserved0", "Reservado."],
                ["16", "4", "tableOffset", "Inicio de FileEntry[]."],
                ["20", "4", "dataOffset", "Inicio alineado a página del contenido."],
                ["24", "4", "createdAt", "Marca de creación."],
                ["28", "4", "tableCrc32", "CRC-32 del tramo de tabla hasta dataOffset, incluido padding."],
                ["32", "4", "dataCrc32", "CRC-32 del área de datos desde dataOffset hasta imageSize."],
                ["36", "4", "headerCrc32", "CRC-32 de la cabecera de 64 bytes con este campo cero."],
                ["40", "24", "reserved", "Reservado."],
            ],
            [55, 55, 150, usableWidth - 260],
            compact=True,
        ),
        p("FileEntry (128 bytes)", "PMH2"),
        makeTable(
            ["Offset", "Bytes", "Campo", "Descripción"],
            [
                ["0", "96", "path", "Ruta UTF-8 completa; el formato no almacena carpetas separadas."],
                ["96", "4", "dataOffset", "Offset del contenido en la imagen."],
                ["100", "4", "storedSize", "Bytes almacenados (pueden estar comprimidos)."],
                ["104", "4", "originalSize", "Tamaño antes de compresión."],
                ["108", "4", "modifiedTime", "Marca temporal de modificación."],
                ["112", "4", "dataCrc32", "CRC-32 IEEE del archivo almacenado."],
                ["116", "2", "mimeType", "Enumeración WebFsFormat::MimeType."],
                ["118", "1", "encoding", "0 none; 1 gzip."],
                ["119", "1", "flags", "Banderas de entrada."],
                ["120", "8", "reserved", "Reservado."],
            ],
            [50, 50, 120, usableWidth - 220],
            compact=True,
        ),
        p("BankCommit (32 bytes)", "PMH2"),
        p("Estructura de 32 bytes. El mapa completo de campos se incluye en la sección final de integridad.", "PMSmall"),
        p("Validación al montar", "PMH2"),
        p("El packer calcula CRCs de tabla y datos. El montaje valida cabecera y tabla; la comprobación integral de la imagen se realiza durante la carga antes del commit, no mediante un nuevo barrido de todos los bytes en cada arranque.", "PMSmall"),
        p("Capacidad efectiva", "PMH2"),
        p("Cada banco tiene 24 bloques nominales (3 MiB). La página del commit queda fuera de la imagen: con todos los bloques utilizables, capacidad máxima = (24 x 64 - 1) x 2048 = 3 MiB - 2 KiB.", "PMSmall"),
        PageBreak(),
    ])

    addSection(story, "13. Integridad, ciclos de vida y límites", "Resumen de cómo interpretar páginas parciales, CRCs, anillos y almacenamiento fuera de la NAND.")
    story.extend([
        makeTable(
            ["Dato", "Integridad / cierre", "Qué puede significar una página incompleta"],
            [
                ["Metadata", "Dos copias CRC32; gana secuencia más nueva.", "Sin copia válida el montaje no conoce particiones/bitmap."],
                ["FAST", "CRC16 de cabecera + CRC16 de cuerpo raíz o CRC16 por continuación.", "Una interrupción puede dejar páginas iniciales válidas y faltar el cierre o páginas siguientes."],
                ["Wave v2", "CRC32 independiente por cabecera/payload + commit CRC32.", "Datos sin commit válido no son una Wave completa confirmada."],
                ["Wave v1", "CRC en paquetes/cabecera + commit duplicado idéntico.", "Se considera cerrado si los dos commits v1 concuerdan y validan."],
                ["Histórico", "CRC16 cabecera y payload.", "La muestra count delimita payload; una página mala se conserva como hueco al descargar."],
                ["Logger", "CRC32 página y bloque.", "La página RAM activa puede no estar aún en NAND; el snapshot web puede exponerla como provisional."],
                ["WebFS", "CRC32 de cabecera/tabla/imagen y commit de banco.", "Un banco sin commit válido no se monta; la imagen anterior puede seguir activa."],
            ],
            [95, 265, usableWidth - 360],
            compact=True,
        ),
        p("WebFS BankCommit (32 bytes)", "PMH2"),
        makeTable(
            ["Offset", "Bytes", "Campo", "Descripción"],
            [
                ["0", "4", "magic", "'WFCM'."],
                ["4", "2", "formatVersion", "1."],
                ["6", "2", "reserved0", "Reservado."],
                ["8", "4", "sequence", "Secuencia del banco activado."],
                ["12", "4", "imageSize", "Tamaño de la imagen cargada."],
                ["16", "4", "imageCrc32", "CRC-32 IEEE de la imagen completa."],
                ["20", "4", "activatedAt", "Tiempo Unix de activación."],
                ["24", "4", "crc32", "CRC del commit de 32 bytes con este campo en cero."],
                ["28", "4", "reserved", "Reservado."],
            ],
            [50, 50, 125, usableWidth - 225],
            compact=True,
        ),
        p("Se escribe en página 63 del último bloque utilizable del banco, luego de verificar la imagen completa.", "PMSmall"),
        p("Qué significa el anillo", "PMH2"),
        p("FAST, Wave, History y Diagnostics reciclan bloques. Al llegar al final, cada store vuelve al siguiente bloque utilizable y borra el bloque que va a reutilizar. Por eso los rangos de IDs son temporales, la capacidad útil depende del tamaño real de cada captura y los registros más antiguos desaparecen al completar la vuelta.", "PMBodyText"),
        p("NAND frente a Flash interna del ESP32", "PMH2"),
        p("Esta guía cubre la NAND externa W25N02KV. Preferences/NVS del ESP32 guarda opciones y metadatos pequeños, por ejemplo perfiles de History, settings de eventos, niveles/salidas del logger y epochs de caché. No guarda las páginas crudas de FAST, Wave, History ni el ring binario del logger. El firmware y el esquema de particiones internos del ESP32 no se detallan en este documento.", "PMBodyText"),
        p("Riesgos de interpretación", "PMH2"),
        p("No leer una estructura packed con alineación nativa del PC; usar little-endian y los tamaños declarados. Los offsets de muestras y WaveRefs son dinámicos según sampleCount. Validar longitud y CRC antes de interpretar. El área spare de NAND no es payload de usuario. Las páginas parcialmente escritas no deben presentarse como registros completos solo porque su magic coincida.", "PMBodyText"),
        p("Fuentes revisadas", "PMH2"),
        p("src/storage/storage_manager.{h,cpp}; nand_partition.h; winbond_spi_nand.h; grid_event_format.h y grid_event_store.cpp; wave_event_format.h y wave_event_store.cpp; history_format.h, history_store.cpp y history_recorder.cpp; diagnostic_store.h/.cpp y diagnostic_logger.h/.cpp; webfs_format.h/.cpp y webfs_store.cpp; fast_rms_format.h; capture_policy.h; meter.cpp. Documento generado desde el árbol de trabajo al 25 de noviembre de 2026; prevalece el firmware si el código cambia.", "PMSmall"),
    ])

    document = SimpleDocTemplate(
        str(outputPath),
        pagesize=pageSize,
        leftMargin=14 * mm,
        rightMargin=14 * mm,
        topMargin=17 * mm,
        bottomMargin=14 * mm,
        title="Power Meter ADE9000 - NAND storage formats",
        author="PowerMeter9000 project",
        subject="Mapa físico NAND y formatos persistidos",
    )
    document.build(story, onFirstPage=drawPageChrome, onLaterPages=drawPageChrome)
    print(outputPath)


if __name__ == "__main__":
    buildPdf()
