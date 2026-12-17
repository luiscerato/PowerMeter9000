// Configura las opciones de la vista preliminar del evento, sin parametros.
function initEventReport() {
    const dialog = document.getElementById("eventReport");
    const controls = [...dialog.querySelectorAll("input,select")];
    // Guarda las preferencias de cada modo aunque el usuario cierre el cuadro sin exportar.
    dialog.addEventListener("change", () => {
        const prefs = {};
        for (const field of controls) prefs[field.id] = field.type === "checkbox" ? field.checked : field.value;
        try { localStorage.setItem("eventReport."+dialog.dataset.mode,JSON.stringify(prefs)); } catch {}
    });
    $("#reportSummary").on("change", function () {
        $("#reportTimeline").parent().prop("hidden", !this.checked);
    });
    $("[data-report]").on("click", function () {
        dialog.dataset.mode = this.dataset.report;
        const full = dialog.dataset.mode === "report";
        $("#reportTitle").text(full ? "Informe técnico" : "Exportar vista");
        $("#reportExtras").prop("hidden", !full);
        $("#reportGroup option:first").prop("disabled", full);
        let prefs;
        try { prefs = JSON.parse(localStorage.getItem("eventReport."+dialog.dataset.mode)); } catch {}
        for (const field of controls) {
            const saved = prefs?.[field.id];
            if (field.type === "checkbox") field.checked = saved !== false;
            else field.value = [...field.options].some(o=>!o.disabled && o.value===saved) ?
                saved : [...field.options].find(o=>!o.disabled).value;
        }
        $("#reportWindowLabel").prop("hidden", !full);
        $("#reportNeutral").parent().prop("hidden", !full);
        $("#reportSummary").parent().prop("hidden", full);
        if (full) $("#reportSummary").prop("checked",true);
        $("#reportSummary").trigger("change");
        dialog.showModal();
    });
    $("#reportCancel").on("click", () => dialog.close());
    $("#reportOpen").on("click", openEventReport);
}

// Crea un elemento en parent con el texto opcional text y la etiqueta tag.
function reportNode(parent, tag, text = "") {
    const node = parent.ownerDocument.createElement(tag);
    node.textContent = text;
    parent.append(node);
    return node;
}

// Resuelve el color de la entrada subject (0 a 3 para RSTN, 4 para red).
function reportPhaseInk(subject) {
    return appAppearance["RSTN"[subject]] || "#157970";
}

// Conserva en node el color hexadecimal ink y la forma kind aun al reabrir el informe.
function markReport(node,ink,kind="phaseMark") {
    node.classList.add(kind);
    node.style.setProperty("--report-ink",ink);
}

// Distingue en node un evento puntual de un estado segun el registro item.
function markReportEvent(node,item) {
    markReport(node,eventHistoryColor(item),item.point?"pointMark":"stateMark");
}

// Presenta el instante local at en milisegundos, incluida la fraccion de segundo.
function reportTime(at) {
    const date = new Date(at);
    return formatEventHistoryTime(date.getTime()) + "." + String(date.getMilliseconds()).padStart(3, "0");
}

// Identifica el cambio del tramo item mas cercano al disparo triggerMs dentro del FAST event.
function reportTransition(event, item, triggerMs) {
    const records = gridEventRecords(event).filter(r => (item.scope ? r.states.subject === item.subject &&
        event.timestamp+r.offsetMs >= item.start-0.999 && event.timestamp+r.offsetMs <= item.end+0.999 :
        eventHistoryPreviewMatchesItem(r.states, item)) &&
        (!item.edges || item.edges.some(e=>e.id===event.id && Math.abs(event.timestamp+r.offsetMs-e.at)<1)));
    const record = records.sort((a,b) => Math.abs(a.offsetMs-triggerMs) - Math.abs(b.offsetMs-triggerMs))[0];
    if (!record) return {label:"Captura asociada", at:triggerMs};
    const state = record.states, recovery = !state.isPoint && state.current === 1 && state.previous > 1;
    const at = event.timestamp + record.offsetMs;
    let label = "Transición intermedia";
    if (state.isPoint) label = "Evento puntual";
    else if (item.endKnown && Math.abs(at-item.end) < 1) label = "Fin del evento";
    else if (Math.abs(at-item.start) < 1) label = "Inicio del evento";
    if (recovery) label += " · Retorno";
    return {label:label + " · " + eventHistoryMarkerName({state}), recovery, at:record.offsetMs, time:reportTime(at)};
}

// Recorta wave alrededor de at (ms) con mayor margen previo, o posterior si recovery indica retorno.
// Si falta prehistoria, completa windowMs con las muestras disponibles del otro extremo.
function reportWaveWindow(wave, at, windowMs, recovery) {
    const samples = wave.samples;
    if (!windowMs || !samples.length) return samples;
    const start = Math.max(samples[0].relativeMs, Math.min(at - windowMs * (recovery ? .3 : .7),
        samples[samples.length-1].relativeMs - windowMs));
    return samples.filter(s => s.relativeMs >= start && s.relativeMs <= start + windowMs);
}

// Genera las series de samples; wave distingue la forma de onda y neutral habilita las señales N.
function reportSignals(samples, wave, neutral) {
    return eventHistorySignalDefinitions(wave).map(([name, key, color, kind]) => ({
        name, color, signalKey:key, signalKind:kind,
        dataPoints:samples.map(s => ({x:s.relativeMs, y:s[key] ?? null}))
    })).filter(series => (neutral || !series.signalKey.endsWith("n")) && series.dataPoints.some(point => Number.isFinite(point.y)));
}

// Dibuja data para panel, marca wavePanel sobre RMS y exporta en PNG o WebP segun quality.
function reportPlot(panel, data, wavePanel, quality) {
    const box = document.createElement("div");
    box.style.cssText = "position:fixed;left:-2000px;top:0;width:1200px;height:685px";
    document.body.append(box);
    const voltage = data.some(s => s.signalKind === "voltage");
    const lines = (panel.lines || []).map(line => line.lineDashType === "dash" ?
        {...line,color:"rgba(68,68,68,.4)"} : {...line});
    if (wavePanel) {
        const points = wavePanel.data[0].dataPoints;
        const startValue = Math.max(points[0].x, wavePanel.min ?? -Infinity);
        const endValue = Math.min(points[points.length-1].x, wavePanel.max ?? Infinity);
        if (startValue < endValue) lines.unshift({startValue,endValue,color:"rgba(47,87,120,.12)",
            label:"Oscilografía",labelFontSize:16,labelFontColor:"#35566e",showOnTop:false});
    }
    const chart = new CanvasJS.Chart(box, {
        animationEnabled:false, legend:{fontSize:19},
        axisX:{title:"Tiempo relativo (ms)", labelFontSize:17, titleFontSize:19,
            viewportMinimum:panel.min, viewportMaximum:panel.max, stripLines:lines},
        axisY:{title:voltage ? "Tensión (V)" : "Corriente (A)", labelFontSize:17, titleFontSize:19},
        axisY2:{title:"Corriente (A)", labelFontSize:17, titleFontSize:19},
        data:data.map(s => ({type:"line", color:s.color.replace(/^rgba\(([^,]+,[^,]+,[^,]+),[^)]+\)$/,"rgb($1)"), showInLegend:true,
            name:(s.signalKind === "current" ? "Corriente " : "Voltaje ") + s.signalKey.slice(-1).toUpperCase(),
            lineDashType:voltage && s.signalKind === "current" ? "dash" : "solid", markerSize:0, connectNullData:false,
            axisYType:voltage && s.signalKind === "current" ? "secondary" : "primary", dataPoints:s.dataPoints}))
    });
    try {
        chart.render();
        const canvas = box.querySelector("canvas");
        return quality === "png" ? canvas.toDataURL() : canvas.toDataURL("image/webp",Number(quality)/100);
    } finally {
        chart.destroy();
        box.remove();
    }
}

// Devuelve las graficas visibles del visor state, limitadas por los interruptores fast y wave.
function reportCurrentPanels(state, fast, wave) {
    const panels = [];
    for (const chart of state.charts) {
        const target = chart.options.signalTarget, isWave = target.endsWith("Wave");
        if (!(isWave ? wave : fast)) continue;
        const data = chart.options.data.filter(s => s.visible !== false);
        if (!data.length) continue;
        panels.push({title:isWave ? "Oscilografía" : "FAST RMS", data, isWave,
            min:chart.axisX[0].get("viewportMinimum"), max:chart.axisX[0].get("viewportMaximum"),
            lines:chart.options.axisX.stripLines});
    }
    return panels;
}

// Abre un documento A4 independiente a partir del evento cargado, sin parametros.
async function openEventReport() {
    const state = eventHistoryPreview, item = state.item;
    const dialog = document.getElementById("eventReport");
    const full = dialog.dataset.mode === "report", group = $("#reportGroup").val();
    const fast = $("#reportFast").prop("checked"), wave = $("#reportWave").prop("checked");
    const windowMs = parseInt($("#reportWindow").val(), 10);
    const quality = $("#reportQuality").val();
    const neutral = full ? $("#reportNeutral").prop("checked") : state.signals.has("vn") || state.signals.has("inn");
    const message = $("#reportMessage").empty();
    if (!fast && !wave) return message.text("Seleccioná al menos una gráfica.");
    const tab = window.open("", "_blank");
    if (!tab) return message.text("Permití abrir una pestaña para ver el informe.");
    tab.opener = null;
    const doc = tab.document, pages = [];
    doc.title = "Power Meter · " + eventHistoryName(item);
    reportNode(doc.head, "style", reportSheetStyle);
    const title = $("#eventHistoryPreviewTitle").text();
    const fields = eventTimeFields(item);
    if (!item.endKnown) fields[1] = ["Fin observado",reportTime(item.end)];
    const type = full ? "Informe de eventos" : "Vista de evento";
    const warning = $("#eventHistoryPreviewWarnings").text() +
        (state.events.some(e => e.partial || e.dropped) || state.waves.some(w => w.partial || w.invalidPackets) ? " Hay capturas parciales." : "");
    // Crea una hoja titulada label; summary reserva los horarios para el resumen.
    function sheet(label, summary = false) {
        const page = reportNode(doc.body, "article");
        pages.push(page);
        const header = reportNode(page,"header");
        header.append(doc.importNode(document.querySelector(".powerBrandMark"),true));
        const brand = reportNode(header,"b","POWER METER");
        reportNode(brand,"small","ADE9000");
        reportNode(header,"span",label === type ? type : type + " · " + label);
        const heading = reportNode(page,"section"), identity = reportNode(heading,"div");
        markReport(reportNode(identity,"h1",title),reportPhaseInk(item.subject));
        if (item.scope) reportNode(identity,"p",item.scope);
        if (!summary) {
            const times = reportNode(heading,"dl");
            for (const [field,value] of fields) {
                reportNode(times,"dt",field);
                reportNode(times,"dd",value);
            }
        }
        if (!item.endKnown) reportNode(page,"aside",item.pendingReturn ? "Retorno por confirmar al final del período." :
            "Sin cierre registrado durante el período observado.");
        if (warning) reportNode(page, "aside", warning.slice(0, 240));
        return page;
    }
    // Distribuye los paneles panels segun la seleccion y rotula el conjunto con label.
    function charts(label, panels, transition = "", time = "") {
        const groups = {screen:[""], phase:neutral ? ["R","S","T","N"] : ["R","S","T"], kind:["voltage","current"], voltage:["voltage"], current:["current"]};
        for (const key of groups[group]) {
            let page;
            const matches = s => !key || s.signalKind === key || s.signalKey.slice(-1).toUpperCase() === key;
            const wavePanel = panels.find(p => p.isWave && p.data.some(matches));
            for (const panel of panels) {
                const data = panel.data.filter(matches);
                if (!data.length) continue;
                const subtitle = key === "voltage" ? "Voltaje" : key === "current" ? "Corriente" : key === "N" ? "Neutro" : key ? "Fase " + key : "";
                if (!page) {
                    page = sheet(label);
                    if (transition) {
                        const heading = reportNode(page,"h2",transition);
                        if (time) reportNode(heading,"time",time);
                    }
                }
                const figure = reportNode(page, "figure");
                const caption=reportNode(figure,"h2",[subtitle,panel.title].filter(Boolean).join(" · "));
                if (key.length===1) markReport(caption,reportPhaseInk("RSTN".indexOf(key)),"phaseHeading");
                const image = reportNode(figure, "img");
                image.alt = panel.title;
                image.src = reportPlot(panel, data, panel.isWave ? null : wavePanel, quality);
            }
        }
    }
    try {
        if (!full) {
            const panels = reportCurrentPanels(state, fast, wave);
            const transitions = [];
            for (const event of state.events) {
                const transition = reportTransition(event,item,0);
                const at = event.timestamp - item.start + transition.at;
                if (panels.some(p => at >= p.min && at <= p.max)) transitions.push(transition.label);
            }
            charts("Vista actual · Capturas " + state.events.map(e => "#" + e.id).join(", ").slice(0,100),
                panels, transitions.length > 2 ? "Varias transiciones" : transitions.join(" / "));
        }
        if ($("#reportSummary").prop("checked")) {
            let page = sheet("Informe de eventos",true);
            const entries = incidentChronology(item);
            reportNode(page,"h2",item.state === 1 && !item.parts && !item.point ? "Resumen del estado normal" : "Resumen del evento");
            const overview = reportNode(page,"section");
            overview.className = "overview";
            for (const [field,value] of fields) {
                const cell = reportNode(overview,"div");
                reportNode(cell,"small",field);
                reportNode(cell,"b",value);
            }
            for (const [index,[name,count]] of chronologyCounts(entries).entries()) {
                const cell = reportNode(overview,"div");
                markReport(reportNode(cell,"small",name),eventHistoryColors[["dip","swell","pulse"][index]],"pointMark");
                reportNode(cell,"strong",count);
            }
            reportNode(overview,"p","Capturas disponibles: " + state.events.length + " FAST · " + state.waves.length + " WAVE");
            if (item.scope) reportNode(overview,"p",incidentScopeText(item));
            if (item.parts) {
                const breakdown = incidentBreakdown(item);
                reportNode(page,"h2","Tiempos por estado" + (item.uncertain ? " · Datos parciales" : ""));
                let times;
                for (const [i,cells] of breakdown.rows.entries()) {
                    if (!times || times.getBoundingClientRect().bottom > page.getBoundingClientRect().bottom - 170) {
                        if (times) page = sheet("Tiempos por estado · continuación");
                        times = reportNode(page,"table");
                        const heading = reportNode(times,"tr");
                        for (const name of ["Estado","Desde","Hasta","Duración"]) reportNode(heading,"th",name);
                    }
                    const row = reportNode(times,"tr");
                    for (const cell of cells) reportNode(row,"td",cell);
                    markReportEvent(row.firstChild,item.rows[i]);
                }
            }
            const timeline = $("#reportTimeline").val();
            if (timeline === "compact") {
                if (page.lastElementChild.getBoundingClientRect().bottom > page.getBoundingClientRect().bottom - 245)
                    page = sheet("Resumen · continuación");
                reportNode(page,"h2","Cronología de eventos durante este período");
                drawChronology(page,entries,null,()=>sheet("Cronología · continuación"),neutral);
            } else if (timeline === "full") {
                let table;
                for (const entry of entries) {
                    const last = page.lastElementChild;
                    if (last.getBoundingClientRect().bottom > page.getBoundingClientRect().bottom - (table ? 145 : 205)) {
                        page = sheet("Cronología · continuación");
                        table = null;
                    }
                    if (!table) {
                        reportNode(page,"h2","Cronología de eventos durante este período");
                        table = reportNode(page,"table");
                    }
                    const row = reportNode(table,"tr");
                    reportNode(row,"td",reportTime(entry.start));
                    markReportEvent(reportNode(row,"td",eventHistoryMarkerName(chronologyMarker(entry,item.start))),entry);
                    reportNode(row,"td",entry.endKnown && entry.startKnown ? chronologyOffset(entry.end-entry.start,false) : "");
                }
                if (!entries.length) reportNode(page,"p","Sin cambios registrados.");
            }
        }
        if (full) for (const [i, segment] of state.fastSegments.entries()) {
            const id = state.events[i].id, waves = wave ? state.waveSegments.filter(w => w.fastId === id) : [];
            const rms = fast ? reportSignals(segment.samples,false,neutral) : [];
            for (const w of waves.length ? waves : [null]) {
                const panels = [];
                const transition = reportTransition(state.events[i], item, w?.triggerMs ?? 0);
                const at = Number.isFinite(w?.triggerMs) ? w.triggerMs : transition.at;
                const lines = [{value:at,color:"#444",lineDashType:"dash",thickness:2}];
                if (fast) panels.push({title:"FAST RMS", data:rms, lines});
                if (w) {
                    const samples = reportWaveWindow(w,at,windowMs,transition.recovery);
                    const span = samples.length ? Math.round(samples[samples.length-1].relativeMs - samples[0].relativeMs) : 0;
                    panels.push({title:"Oscilografía · " + span + " ms", isWave:true, data:reportSignals(samples,true,neutral), lines});
                }
                charts("FAST #" + id + " · " + reportTime(segment.timestamp) + (w ? " · WAVE #" + w.waveId : ""), panels, transition.label, transition.time);
            }
        }
        if (!doc.querySelector("img")) {
            tab.close();
            return message.text("No hay gráficas disponibles para esa selección.");
        }
        if (full) {
            const events = [...state.events].sort((a,b) => a.timestamp-b.timestamp);
            const first = events[0], last = events[events.length-1];
            const initial = $("#reportFirst").prop("checked"), final = $("#reportLast").prop("checked");
            const missing = state.item.ids.length > events.length;
            // Las lecturas pertenecen a la raiz FAST, no al instante exacto de cada marca secundaria.
            for (const event of events) {
                const begin = initial && event === first, end = final && event === last;
                if (!begin && !end) continue;
                const label = begin && end ? "Única captura" : begin ? "Primera captura" : "Última captura";
                const page = sheet(label + " disponible · FAST #" + event.id);
                reportNode(page,"h2","Mediciones · " + reportTime(event.timestamp));
                if (missing) reportNode(page,"aside","Faltan capturas. Esta medición puede no corresponder al extremo del incidente.");
                const host = reportNode(page,"div");
                host.className = "annex";
                renderGridSnapshot(event.snapshot,$(host),historyKiloUnits);
                for (const tr of host.querySelectorAll("thead tr")) {
                    for (let i=0;i<4;i++) markReport(tr.cells[i+1],reportPhaseInk(i));
                }
            }
            if ($("#reportSettings").prop("checked")) {
                let previous;
                for (const event of events) {
                    const key = JSON.stringify(event.settings || null);
                    if (key === previous) continue;
                    previous = key;
                    const page = sheet("Configuración registrada · FAST #" + event.id);
                    reportNode(page,"h2","Condiciones de detección · " + reportTime(event.timestamp));
                    const host = reportNode(page,"div");
                    host.className = "annex";
                    renderGridSettings(event.settings,$(host));
                }
            }
        }
        dialog.close();
        await finishReport(tab,pages,{type,title,start:item.start,end:item.end,created:Date.now(),duration:fields[2][1]});
    } catch (error) {
        tab.close();
        message.text("No se pudo generar la vista: " + error.message);
    }
}

// Numera pages y conserva el documento de tab con su ficha metadata en la biblioteca local.
// preview permite mostrar el documento guardado sin pedir el visor al servidor.
async function finishReport(tab,pages,metadata,preview) {
        const doc = tab.document;
        pages.forEach((page,i) => {
            const footer = reportNode(page,"footer");
            reportNode(footer,"b","Smart Sensing Lab");
            const link = reportNode(footer,"a","meter.smartsensinglab.com.ar");
            link.href = "https://meter.smartsensinglab.com.ar/";
            link.target = "_blank";
            link.rel = "noopener noreferrer";
            reportNode(footer,"span","Página " + (i+1) + " de " + pages.length);
        });
        try {
            const id = await saveReport(metadata,doc.body.innerHTML);
            if (!tab.closed && preview) preview(tab,id);
            else if (!tab.closed) tab.location.replace(new URL("report.html?id="+id,document.baseURI).href);
        } catch (error) {
            const note = reportNode(doc.body,"nav","Vista temporal: no se pudo guardar el informe. " + error.message);
            doc.body.prepend(note);
        }
}
