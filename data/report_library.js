const reportNav = document.querySelector("nav");
const reportStatus = document.querySelector("#status");
const reportFile = document.querySelector("#file");
const reportId = Number(new URLSearchParams(location.search).get("id"));
document.body.classList.toggle("embedded",window.self !== window.top);


// Valida el HTML html en una plantilla inerte. Solo se admiten elementos de impresion.
function readReportPages(html) {
    const template = document.createElement("template");
    template.innerHTML = html;
    const content = template.content;
    const tags = new Set("article header svg path b small span section div h1 h2 h6 p dl dt dd aside strong table colgroup col thead tbody tr th td time figure img footer a br".split(" "));
    const invalid = new Error("El contenido del informe no es compatible.");
    if (!content.querySelector("article footer")) throw invalid;
    for (const node of content.querySelectorAll("*")) {
        if (!tags.has(node.localName)) throw new Error("Elemento de informe no admitido: "+node.localName);
        for (const attr of [...node.attributes]) {
            if (attr.name === "style") {
                const {width,backgroundColor} = node.style;
                const ink=node.style.getPropertyValue("--report-ink").trim();
                node.removeAttribute("style");
                if (/^#[0-9a-f]{6}$/i.test(ink)) node.style.setProperty("--report-ink",ink);
                if (node.localName === "col" && /^\d+(\.\d+)?%$/.test(width)) node.style.width = width;
                if (node.localName === "tr" && /^rgba?\([\d., ]+\)$/.test(backgroundColor)) node.style.backgroundColor = backgroundColor;
            } else if (attr.name === "src" && node.localName === "img") {
                if (!/^data:image\/(png|webp);base64,[a-zA-Z0-9+/]+=*$/.test(attr.value)) throw invalid;
            } else if (attr.name === "href" && node.localName === "a") {
                if (attr.value !== "https://meter.smartsensinglab.com.ar/") throw invalid;
            } else if (!/^(class|alt|scope|colspan|rowspan|target|rel|viewBox|d|stroke-width|stroke-linecap|stroke-linejoin|aria-hidden)$/.test(attr.name)
                && !(["stroke","fill"].includes(attr.name) && ["none","currentColor"].includes(attr.value)))
                throw new Error("Atributo de informe no admitido: "+attr.name);
        }
    }
    return content;
}


// Comprueba version, integridad, campos y paginas del archivo file antes de guardarlo.
async function importReport(file) {
    if (file.size < 9 || file.size > 128*1024*1024) throw new Error("Tamaño no admitido (máximo 128 MiB).");
    const data = new DataView(await file.arrayBuffer()), bytes = new Uint8Array(data.buffer,8);
    if (data.getUint32(0) !== 0x504d5201) throw new Error("Formato o versión no compatible.");
    if (data.getUint32(4,true) !== reportChecksum(bytes)) throw new Error("Archivo dañado: CRC incorrecto.");
    const {metadata,html} = JSON.parse(new TextDecoder().decode(bytes));
    const {type,title,start,end,created,duration} = metadata;
    if (![type,title,duration,html].every(s=>typeof s==="string" && s.length) ||
        ![start,end,created].every(n=>Number.isFinite(n) && Number.isFinite(new Date(n).getTime())) || end<start)
        throw new Error("Datos de informe inválidos.");
    readReportPages(html);
    await saveReport({type,title,start,end,created,duration},html);
    await listReports();
}

// Agrega a host un boton con texto label que ejecuta action y comunica fallos.
function reportButton(host,label,action) {
    const button = document.createElement("button");
    button.textContent = label;
    button.onclick = async () => {
        button.disabled = true;
        reportStatus.textContent = "";
        try { await action(); }
        catch (error) { reportStatus.textContent = error.message; }
        finally { button.disabled = false; }
    };
    host.append(button);
    return button;
}

// Presenta el peso bytes en unidades binarias.
function reportSize(bytes) {
    return bytes < 1048576 ? Math.ceil(bytes/1024)+" KiB" : (bytes/1048576).toFixed(2)+" MiB";
}


// Abre id y restaura la posicion de lectura de esta pestaña. printNow solicita impresion.
async function showReport(id,printNow) {
    const {metadata,html} = JSON.parse(await (await getReportBlob(id)).text());
    const pages = readReportPages(html);
    document.title = metadata.type+" · "+metadata.title;
    document.querySelector("main").remove();
    document.body.classList.add("preview");
    const style = document.createElement("style");
    style.textContent = reportSheetStyle;
    document.head.append(style);
    document.body.append(pages);
    reportButton(reportNav,"Imprimir",()=>window.print());
    reportButton(reportNav,"Exportar",()=>downloadReport(id));
    setupReportZoom();
    const position = "reportScroll."+id;
    try { window.scrollTo(0,Number(sessionStorage.getItem(position))); } catch {}
    window.addEventListener("pagehide",()=>{try { sessionStorage.setItem(position,String(scrollY)); } catch {}});
    if (printNow) {
        history.replaceState(null,"","report.html?id="+id);
        await Promise.all([...document.images].map(image=>image.decode()));
        window.print();
    }
}

// Lista los metadatos locales en orden de incorporacion, sin parametros.
async function listReports() {
    const entries = await reportTransaction(false,index=>index.getAll());
    document.querySelector("#total").textContent = entries.length ?
        entries.length+" en este navegador · "+reportSize(entries.reduce((sum,e)=>sum+e.size,0)) :
        "Todavía no hay informes guardados en este navegador.";
    const list = document.querySelector("#list");
    list.replaceChildren();
    for (const entry of entries.reverse()) {
        const row = document.createElement("div"), info = document.createElement("div");
        const link = document.createElement("a"), details = document.createElement("small");
        row.className = "row";
        info.className = "info";
        link.href = "report.html?id="+entry.id;
        link.textContent = "#"+entry.id+" · "+entry.type+" · "+entry.title;
        details.textContent = new Date(entry.start).toLocaleString("es-AR")+" al "+new Date(entry.end).toLocaleString("es-AR")+
            " · "+entry.duration+" · Generado: "+new Date(entry.created).toLocaleString("es-AR")+" · "+reportSize(entry.size);
        info.append(link,details);
        row.append(info);
        reportButton(row,"Imprimir",()=>location.assign(link.href+"&print=1"));
        reportButton(row,"Exportar",()=>downloadReport(entry.id));
        reportButton(row,"Eliminar",async ()=>{
            if (!confirm("¿Eliminar el informe #"+entry.id+" · "+entry.title+" de este navegador?")) return;
            await reportTransaction(true,(index,documents)=>{
                documents.delete(entry.id);
                return index.delete(entry.id);
            });
            await listReports();
        }).className = "danger";
        list.append(row);
    }
}

reportNav.querySelector("a").hidden = !reportId;
document.querySelector("#importReport").hidden = !!reportId;
document.querySelector("#importReport").onclick = ()=>reportFile.click();
reportFile.onchange = async ()=>{
    reportStatus.textContent = "";
    try { if (reportFile.files.length) await importReport(reportFile.files[0]); }
    catch (error) { reportStatus.textContent = "No se pudo importar: "+error.message; }
    finally { reportFile.value = ""; }
};
window.addEventListener("pageshow",event=>{
    if (event.persisted && !reportId) listReports().catch(error=>reportStatus.textContent=error.message);
});
(reportId ? showReport(reportId,location.search.includes("print=1")) : listReports())
    .catch(error=>reportStatus.textContent=error.message);
