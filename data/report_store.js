// Estilo compartido por la paginacion original y la lectura de documentos guardados.
const reportSheetStyle = `
        *{box-sizing:border-box}body{margin:0;background:#e8edf1;color:#182d3a;font:10pt Arial,sans-serif}
        article{background:white;margin:7mm auto;width:210mm;height:297mm;padding:10mm;display:flex;flex-direction:column;gap:3mm;box-shadow:0 2px 12px #0002}
        section{display:grid;grid-template-columns:1fr auto;align-items:center;gap:4mm}
        section p{margin-top:1.5mm;color:#456477;font-size:9pt}
        dl{display:grid;grid-template-columns:auto auto;gap:1mm 4mm;margin:0;font-variant-numeric:tabular-nums}
        dt{color:#456477}dd{margin:0;text-align:right;font-weight:bold}dd:last-child{color:#135e65}
        header,footer{display:flex;align-items:center;gap:2mm;color:#456477;font-size:9pt}
        header{border-bottom:1.5px solid #197978;padding-bottom:2mm}
        header svg{width:10mm;height:10mm;color:#147776;flex:none}
        header b{font-size:11pt;line-height:1;color:#182d3a;white-space:nowrap}
        header small{display:block;font-size:8pt;margin-top:1mm;color:#456477;font-weight:normal}
        header span{margin-left:auto;text-align:right;line-height:1.3;font-variant-numeric:tabular-nums}
        footer{margin-top:auto;border-top:1px solid #b3cbcb;padding-top:2.5mm}
        footer b{color:#135e65}footer a{color:#456477;text-decoration:none;border-left:1px solid #b3cbcb;padding-left:2mm}
        footer span{margin-left:auto;font-variant-numeric:tabular-nums}
        figure h2{border-left:3px solid #197978;padding-left:2mm}
        :is(.phaseMark,.stateMark,.pointMark)::before{content:"";display:inline-block;width:.72em;height:.72em;margin-right:.4em;vertical-align:baseline;background:var(--report-ink);box-shadow:inset 0 0 0 1px #0002}
        .phaseMark::before{border-radius:50%}
        .pointMark::before{clip-path:polygon(0 0,100% 0,50% 100%)}
        .phaseHeading{border-left:3px solid var(--report-ink);padding:1mm 2mm;background:color-mix(in srgb,var(--report-ink) 8%,white);color:color-mix(in srgb,var(--report-ink) 48%,#081a22)}
        th.phaseMark{color:color-mix(in srgb,var(--report-ink) 48%,#081a22)}
        .linePair th,.lineRecords th,.lineData th,.annex thead th{background:#eef4f5;color:#38535c}
        th{color:#135e65;border-bottom:1px solid #197978}
        h1,h2,p{margin:0}h1{font-size:18pt}h2{font-size:12pt;color:#135e65}
        strong{font-size:15pt}table{width:100%;border-collapse:collapse;font-size:9pt}
        td,th{text-align:left;border-bottom:1px solid #dae4e8;padding:1.2mm}td:first-child{white-space:nowrap}
        tr:nth-child(even){background:#f4f8f8}table{font-variant-numeric:tabular-nums}
        .chronology{table-layout:fixed}.chronology small{display:block;color:#456477}.chronology td,.chronology th{text-align:center;font-size:8.5pt;padding:.6mm .3mm}
        .chronoTimes{display:flex;flex-wrap:wrap;justify-content:center;align-items:center;gap:1px 6px}
        .chronoTimes b{font-size:inherit;font-weight:500}.chronoTimes span{color:#456477}
        .overview{grid-template-columns:repeat(3,1fr);gap:3mm 5mm;padding:3mm 0;border-bottom:1px solid #c6d5dc}
        .overview div{display:grid;gap:1mm}
        .overview small{font-size:9pt;color:#456477}
        .overview b{font-size:10pt;font-variant-numeric:tabular-nums}
        .overview strong{font-size:16pt;color:#135e65}
        .overview p{grid-column:1/-1;margin:0}
        h2 time{float:right;font-size:10pt;font-variant-numeric:tabular-nums;color:#456477}
        h6{font-size:10pt;margin:4mm 0 1mm;color:#135e65}.annex p{margin:2mm 0;color:#456477}
        .annex table{font-size:8.5pt}.annex td{overflow-wrap:anywhere;white-space:normal}
        figure{flex:1;min-height:0;margin:0;display:flex;flex-direction:column;gap:2mm}
        img{width:100%;flex:1;min-height:0;object-fit:contain}aside{color:#874600}
    
        img.phaseTimePlot{flex:none;height:54mm}
        img.lineTimeline{flex:none;height:65mm}
        img.lineTotals{flex:none;height:41mm}
        img.lineDistribution{flex:none;height:185mm}
        .linePair{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:5mm}
        .linePair section{display:block;min-width:0}.linePair h2{font-size:10pt}
        .linePair img{height:29mm}.linePair table,.lineRecords{font-size:8pt}
        .linePair td,.linePair th{padding:.75mm}.lineRecords td:first-child{white-space:normal}
        .lineOverview{gap:2mm;padding:1mm 0}.lineOverview small{font-size:8pt}
        img.lineBars{height:56mm;flex:none}
        .lineData{font-size:7.5pt;table-layout:fixed}.lineData td,.lineData th{padding:.55mm;overflow-wrap:anywhere;white-space:normal}
        .lineData small{display:block;color:#456477;font-size:7pt}
        .lineNotes{margin-top:auto;padding-top:2mm;border-top:1px solid #c6d5dc;font-size:8.5pt;color:#526670;line-height:1.35}
        .lineNotes + footer{margin-top:0}
        @page{size:A4;margin:0}
        @media print{body{background:white}article{margin:0;box-shadow:none;break-after:page;print-color-adjust:exact}article:last-child{break-after:auto}nav{display:none!important}}
`;

// Calcula CRC32 del bloque bytes del archivo PMR, sin incluir la cabecera.
function reportChecksum(bytes) {
    let crc = -1;
    for (const byte of bytes) {
        crc ^= byte;
        for (let i=0;i<8;i++) crc = (crc>>>1) ^ ((crc & 1) ? 0xedb88320 : 0);
    }
    return (crc ^ -1) >>> 0;
}

// Recupera el documento id sin consultar el medidor.
async function getReportBlob(id) {
    const blob = await reportTransaction(false,(_,documents)=>documents.get(id));
    if (!blob) throw new Error("El informe no existe en este navegador.");
    return blob;
}

// Descarga el informe id con firma PMR, version y CRC32 little endian.
async function downloadReport(id) {
    const blob = await getReportBlob(id);
    const header = new Uint8Array([80,77,82,1,0,0,0,0]);
    new DataView(header.buffer).setUint32(4,reportChecksum(new Uint8Array(await blob.arrayBuffer())),true);
    const link = document.createElement("a");
    link.href = URL.createObjectURL(new Blob([header,blob],{type:"application/octet-stream"}));
    link.download = "PowerMeter-"+id+".pmreport";
    link.click();
    setTimeout(()=>URL.revokeObjectURL(link.href),30000);
}

// Ajusta las hojas A4 al espacio visible sin modificar el formato de impresion en la ventana target.
function setupReportZoom(target=window) {
    const document=target.document, reportNav=document.querySelector("nav");
    const control = document.querySelector("#zoom");
    control.hidden = false;
    // Calcula la escala a partir del ancho y alto disponibles en pixeles CSS.
    function resizePages() {
        const pxPerMm = 96 / 25.4;
        const width = (document.documentElement.clientWidth - 16) / (210 * pxPerMm);
        const height = (target.innerHeight - reportNav.offsetHeight - 26) / (297 * pxPerMm);
        const scale = control.value === "fit" ? Math.min(width,height) : control.value === "width" ? width : Number(control.value);
        document.body.style.setProperty("--scale",Math.max(.05,scale));
    }
    control.onchange = resizePages;
    target.addEventListener("resize",resizePages);
    new target.ResizeObserver(resizePages).observe(reportNav);
    resizePages();
}

// Abre la biblioteca local. El indice permite listar sin cargar todas las imagenes.
function openReportStore() {
    return new Promise((resolve,reject)=>{
        const request = indexedDB.open("powerMeterReports",1);
        request.onupgradeneeded = () => {
            request.result.createObjectStore("index",{keyPath:"id",autoIncrement:true});
            request.result.createObjectStore("documents");
        };
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
    });
}

// Ejecuta action sobre indice y documentos en una transaccion; write habilita cambios atomicos.
async function reportTransaction(write, action) {
    const db = await openReportStore();
    try {
        return await new Promise((resolve,reject)=>{
            const tx = db.transaction(["index","documents"],write ? "readwrite" : "readonly");
            tx.onabort = () => reject(tx.error);
            const request = action(tx.objectStore("index"),tx.objectStore("documents"));
            tx.oncomplete = () => resolve(request.result);
        });
    } finally { db.close(); }
}

// Guarda metadata y html con ID local nuevo incluso si se importa desde otro medidor.
function saveReport(metadata,html) {
    const blob = new Blob([JSON.stringify({metadata,html})],{type:"application/json"});
    return reportTransaction(true,(index,documents)=>{
        const key = index.add({...metadata,size:blob.size});
        key.onsuccess = () => documents.add(blob,key.result);
        return key;
    });
}
