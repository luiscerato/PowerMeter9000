const lineInputs = [4,0,1,2,3];
let recordPage = 0;
const recordHeaders = ["Inicio","Entrada","Condición","Fin","Duración"];

// Crea selectores independientes en host para las entradas ids.
function lineInputsControl(host,ids) {
    for (const id of ids) {
        $("<label>").attr("data-line-phase","RSTN"[id] || "grid").append($("<input type='checkbox' checked>").val(id)," "+gridSubjectName(id)).appendTo(host);
    }
}

// Lee las entradas seleccionadas en el contenedor selector.
function lineSelected(selector) {
    return [...document.querySelectorAll(selector+" input:checked")].map(input=>Number(input.value));
}

// Inicializa los controles de analisis y copia local, sin acceder al medidor.
function initLineAnalysis() {
    lineInputsControl("#phaseSelection",[0,1,2,3]);
    lineInputsControl("#recordSelection",lineInputs);
    $("#phaseSelection").on("change",renderEventStatistics);
    $("#phaseAnalysis-tab,#lineSummary-tab").on("shown.bs.tab",renderEventStatistics);
    $("#recordSelection,#historyListMode,#lineNormal").on("change",()=>{
        recordPage=0;
        if (eventHistory.range) renderEventHistory();
    });
    $("#lineCopy,#lineCsv").on("click",function(){exportLineRecords(this.id==="lineCsv");});
}

// Calcula las filas de intervals entre from y to para subjects con unidad unit y filtros enabled.
function lineDistribution(intervals,from,to,subjects,unit,enabled) {
    const types=eventStatisticsAvailableTypes(subjects).filter(type=>enabled.has(type.key==="phaseLoss"?"outage":type.key));
    const result=buildEventStatistics(intervals,from,to,unit,subjects);
    return {types,result};
}

// Selecciona y ordena los registros de items segun options, dentro del rango from/to.
function lineRecords(items,from,to,options) {
    const rows=items.filter(item=>options.entries.includes(item.subject) && item.start<to &&
        (item.point ? item.start>=from : item.end>from) &&
        (!item.point && item.state===1 ? options.normal : options.types.has(eventHistoryType(item))));
    rows.sort((a,b)=>{
        if (options.group) {
            const byEntry=lineInputs.indexOf(a.subject)-lineInputs.indexOf(b.subject);
            if (byEntry) return byEntry;
            const byType=eventHistoryName(a).localeCompare(eventHistoryName(b),"es");
            if (byType) return byType;
        }
        return a.start-b.start || a.subject-b.subject;
    });
    return rows;
}

// Reune los registros segun los filtros actuales del listado, sin parametros.
function currentLineRecords() {
    if (!eventHistory.plot) return [];
    const {from,to}=eventHistory.range;
    return lineRecords(eventHistory.plot.items,from,to,{entries:lineSelected("#recordSelection"),
        normal:$("#lineNormal").prop("checked"),group:$("#historyListMode").val()==="group",types:eventHistory.types});
}

// Formatea item y limita la duracion a la parte del intervalo from/to observada.
function lineRecordCells(item,from,to) {
    const start=Math.max(from,item.start), end=Math.min(to,item.end);
    const first=reportTime(start)+(item.start<from?" (previo)":item.startKnown?"":" (observado)");
    const last=reportTime(end)+(item.endAtStartup?" (estimado)":item.end>to || !item.endKnown?" (observado)":"");
    return [first,eventHistoryLaneName(item.lane),eventHistoryName(item),last,
        item.uncertain || !(item.sequence || item.startKnown && item.endKnown) ? "Sin confirmar" : formatEventStatisticsDuration(end-start)];
}

// Recorta items para la pagina visible sin limitar el archivo exportado.
function lineRecordPage(items) {
    const size=50,last=Math.max(0,Math.ceil(items.length/size)-1);
    recordPage=Math.min(recordPage,last);
    const pager=$("#linePager").empty();
    const compact=$("#historyListMode").val()==="matrix";
    $("#lineCopy,#lineCsv").prop("disabled",!items.length || compact);
    $("#lineCopyStatus").empty();
    if (!compact && last) {
        for (const direction of [-1,1]) {
            if (direction===1) pager.append($("<span>").text("Página "+(recordPage+1)+" de "+(last+1)+" · "+items.length+" registros"));
            $("<button type='button' class='btn btn-outline-secondary btn-sm'>").text(direction<0?"Anterior":"Siguiente")
                .prop("disabled",recordPage+direction<0 || recordPage+direction>last)
                .on("click",()=>{recordPage+=direction;renderEventHistory();}).appendTo(pager);
        }
    }
    return items.slice(recordPage*size,(recordPage+1)*size);
}

// Exporta todo el listado filtrado como CSV si csv es verdadero, o copia texto tabulado.
async function exportLineRecords(csv) {
    const {from,to}=eventHistory.range, rows=currentLineRecords().map(item=>lineRecordCells(item,from,to));
    const status=$("#lineCopyStatus");
    try {
        const data=[recordHeaders,...rows].map(row=>csv ? row.map(cell=>'"'+cell.replaceAll('"','""')+'"').join(";") : row.join("\t")).join("\r\n");
        if (csv) {
            const link=document.createElement("a");
            link.href=URL.createObjectURL(new Blob(["\ufeff",data],{type:"text/csv;charset=utf-8"}));
            link.download="registros-"+from+".csv";
            link.click();
            setTimeout(()=>URL.revokeObjectURL(link.href),30000);
        } else if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(data);
        else {
            // En HTTP local no siempre esta disponible Clipboard API.
            const area=document.createElement("textarea");
            area.value=data;
            document.body.append(area);
            area.select();
            try { if (!document.execCommand("copy")) throw Error(); } finally { area.remove(); }
        }
        status.text(rows.length+(csv?" registros exportados":" registros copiados"));
    } catch { status.text("No se pudo exportar la tabla."); }
}

// Genera series de totales y tiempos comparables con los mismos limites para pantalla e informe.
// result es el balance de intervals, from/to el periodo y ids las fases visibles.
function lineTotalsModel(result,intervals,from,to,ids) {
    const totals={...result.phaseMetrics,outage:result.gridMetrics.outage,phaseLoss:result.gridMetrics.phaseLoss,neutral:result.neutral};
    const phases=ids.map(id=>{
        const entries=intervals.filter(item=>item.subject===id && item.start<to && item.end>=from);
        return {id,values:calculateEventStatistics(entries,from,to),available:entries.length>0};
    });
    const types=eventStatisticsTypes.filter(t=>t.key!=="abnormal" && t.key!=="phaseLoss");
    const maxima=[true,false].map(timed=>Math.max(1,...phases.flatMap(row=>types.filter(t=>!!t.timed===timed).map(t=>row.values[t.key].starts))));
    return {totals,phases,maxima};
}

// Separa magnitudes graficables para row (sin id para red) y filtra por enabled.
function lineTotalSeries(row,enabled) {
    return eventStatisticsTypes.filter(type=>{
        if (!enabled.has(type.key==="phaseLoss"?"outage":type.key)) return false;
        if (row.id===undefined) return !["current","abnormal"].includes(type.key);
        if (row.id===3) return ["neutral","current"].includes(type.key) || row.values[type.key].starts>0;
        return !["neutral","phaseLoss","abnormal"].includes(type.key);
    }).map(type=>({...type,...row.values[type.key],name:type.key==="outage" && row.id===undefined ? "Corte general":type.name}));
}

// Grafica series con la escala comun maximum cuando se comparan fases.
function lineTotalsPlot(series,maximum) {
    const ctx=lineCanvas(450), max=maximum || Math.max(1,...series.map(t=>t.starts));
    const step=1380/series.length;
    ctx.fillStyle="#d9e3e5";
    ctx.fillRect(10,343,1380,3);
    series.forEach((t,i)=>{
        const x=10+step*(i+.5),height=260*t.starts/max;
        ctx.fillStyle=eventHistoryColors[t.key];
        ctx.fillRect(x-step*.25,343-height,step*.5,height);
        ctx.textAlign="center";
        ctx.fillStyle="#203b44";ctx.font="bold 46px Arial";
        ctx.fillText(String(t.starts),x,307-height,step-12);
        ctx.font="38px Arial";ctx.fillText(t.name,x,400,step-12);
    });
    return ctx.canvas.toDataURL();
}

// Dibuja las columnas web con escala local a series y descripcion title.
function lineWebBars(panel,series,title) {
    const peak=Math.max(1,...series.map(item=>item.starts));
    const step=Math.ceil(peak/4), top=Math.ceil(peak/step)*step;
    const chart=$("<div class='lineBarsWeb'>").attr({role:"img","aria-label":title+": "+series.map(t=>t.name+" "+t.starts).join(", ")}).appendTo(panel);
    for (let n=0;n<=top;n+=step) {
        $("<span>").text(n).css("bottom",100*n/top+"%").appendTo(chart);
    }
    const labels={outage:"Corte",phaseLoss:"Parcial",low:"Baja V",high:"Alta V",neutral:"Neutro",current:"Alta I",dip:"DIP",swell:"Swell",pulse:"Pico I"};
    for (const item of series) {
        const column=$("<div>").attr("title",item.name+": "+item.starts).appendTo(chart);
        $("<b>").attr("data-count",item.starts).css({"--bar":eventHistoryColors[item.key],height:100*item.starts/top+"%"}).appendTo(column);
        $("<small>").text(labels[item.key] || item.name).appendTo(column);
    }
}

// Presenta row bajo host con escalas maxima, tipos enabled y formatos options.
function drawLineTotals(host,row,maxima,enabled,options={charts:true,tables:true}) {
    const pair=$("<div class='linePair'>").appendTo(host);
    const types=lineTotalSeries(row,enabled);
    for (const timed of [true,false]) {
        const series=types.filter(t=>!!t.timed===timed);
        if (!series.length) continue;
        const title=timed?"Cambios de estado":"Eventos puntuales";
        const panel=$("<section>").append($("<h2>").text(title)).appendTo(pair);
        if (options.charts && panel[0].ownerDocument===document) lineWebBars(panel,series,title);
        else if (options.charts) $("<img>").attr({alt:title,src:lineTotalsPlot(series,maxima?.[timed?0:1])}).appendTo(panel);
        if (!options.tables) continue;
        const table=$("<table class='table table-sm'>").appendTo(panel);
        table.append($("<tr>").append((timed?["Estado","Cantidad","Tiempo"]:["Evento","Cantidad"]).map(text=>$("<th>").text(text))));
        for (const item of series) {
            const tr=$("<tr>").append($("<td>").text(item.name),$("<td>").text(item.starts)).appendTo(table);
            if (timed) tr.append($("<td>").text(formatEventStatisticsDuration(item.durationMs)+(item.partial?" *":"")));
        }
    }
    if (!types.length) pair.text("Sin tipos seleccionados.");
}

// Pinta la pestaña visible desde result e intervals para el intervalo from/to.
function renderLineTotals(result,intervals,from,to) {
    const compare=$("#phaseAnalysis").hasClass("active");
    if (!compare && !$("#lineSummary").hasClass("active")) return;
    const host=$(compare?"#phasePlots":"#lineTotals").empty();
    if (eventHistory.controller || !intervals.length) return;
    const model=lineTotalsModel(result,intervals,from,to,compare?lineSelected("#phaseSelection"):[]);
    if (!compare) return drawLineTotals(host,{values:model.totals},null,new Set(eventHistoryTypes.map(t=>t.key)));
    if (!model.phases.length) host.text("Seleccioná una fase o el neutro.");
    for (const row of model.phases) {
        host.append($("<h3>").attr("data-line-phase","RSTN"[row.id]).text(gridSubjectName(row.id)));
        if (row.available) drawLineTotals(host,row,model.maxima,eventHistory.types);
        else host.append($("<p>").text("Sin registros en el período."));
    }
}
