// Prepara el balance result con intervals de from a to, titulo title y seccion opcional section.
function configureLineReport(result,intervals,from,to,title,section) {
    const dialog=document.getElementById("lineReport"), form=dialog.querySelector("form");
    const box=$("#lineOptions").empty(), fields=form.elements;
    const view={summary:true,timeline:true,distribution:true,phases:!!lineSelected("#phaseSelection").length,
        records:!!lineSelected("#recordSelection").length,charts:true,tables:true,
        unit:$("#eventStatisticsUnit").val(),subjects:[...eventStatisticsSubjects],ids:lineSelected("#phaseSelection"),
        entries:lineSelected("#recordSelection").filter(id=>eventHistory.lane==="all" || id===Number(eventHistory.lane.split(":")[0])),
        types:[...eventHistory.types],normal:$("#lineNormal").prop("checked"),order:$("#historyListMode").val()};
    view.records=!!view.entries.length;
    const sections={summary:"Resumen",distribution:"Distribución temporal",phases:"Análisis por fase",records:"Registros"};
    if (section) {
        for (const key of Object.keys(sections)) view[key]=key===section;
        view.timeline=view.summary;
    }
    $("#lineReportTitle").text(section?"Exportar · "+sections[section]:"Informe del período");
    let custom={...view};
    if (!section) try { Object.assign(custom,JSON.parse(localStorage.getItem("lineSections"))); } catch {}
    fields.mode.value="view";
    $("#lineReportPeriod").text(title);
    form.querySelector('[type="button"]').onclick=()=>dialog.close();
    // Agrega un grupo label con controles choices, usando name para selecciones multiples.
    function group(label,choices,name) {
        box.append($("<b>").text(label));
        const row=$("<div class='lineTools'>").appendTo(box);
        for (const [key,text] of choices) row.append($("<label>").attr("data-line-phase",name && name!=="types"?"RSTN"[key] || "grid":null).append(
            $("<input type='checkbox'>").attr("name",name || key).val(key),text));
        return row;
    }
    group("Secciones",[["summary","Resumen global"],["distribution","Distribución"],["phases","Análisis por fase"],["records","Registros"]]);
    group("Contenido estadístico",[["timeline","Línea temporal del resumen"],["charts","Gráficas"],["tables","Tablas"]]);
    const inputs=lineInputs.map(id=>[id,gridSubjectName(id)]);
    group("Distribución en el tiempo",inputs,"subjects").prepend($("#eventStatisticsUnit").clone().removeAttr("id").attr("name","unit"));
    group("Análisis por fase",inputs.slice(1),"ids");
    group("Registros",inputs,"entries");
    group("Orden de registros",[["normal","Mostrar tramos normales"]]).prepend($("#historyListMode").clone().removeAttr("id").attr("name","order"));
    group("Filtros de detalle · no modifican el resumen",eventHistoryTypes.map(t=>[t.key,t.label]),"types");
    // Aplica los valores prefs sin modificar los controles de las pestañas.
    function apply(prefs) {
        box.prop("disabled",fields.mode.value==="view");
        for (const input of box.find("input")) {
            const value=prefs[input.name];
            input.checked=Array.isArray(value)?value.map(String).includes(input.value):!!value;
        }
        fields.unit.value=prefs.unit;
        fields.order.value=prefs.order;
    }
    // Valida el alcance y calcula la cantidad de intervalos sin releer capturas.
    function update(event) {
        if (!event || event.target.name==="mode") apply(fields.mode.value==="view"?view:custom);
        const input=event?.target;
        if (input?.name==="subjects" && input.checked) {
            for (const other of fields.subjects) if ((other.value==="4") !== (input.value==="4")) other.checked=false;
        }
        const options={unit:fields.unit.value,order:fields.order.value};
        for (const key of ["subjects","entries","ids","types"]) options[key]=[];
        for (const field of box.find("input")) {
            if (Array.isArray(options[field.name])) {
                if (field.checked) options[field.name].push(field.name==="types"?field.value:Number(field.value));
            } else options[field.name]=field.checked;
        }
        if (fields.mode.value==="custom") custom=options;
        const unit=eventStatisticsGranularity(from,to,options.unit);
        let rows=0;
        if (options.distribution) for (let at=eventStatisticsFloor(from,unit);at<to && rows<=1000;at=eventStatisticsNext(at,unit)) rows++;
        const error=rows>1000?"Más de 1000 intervalos. Elegí una agrupación mayor.":
            !options.summary && !options.distribution && !options.phases && !options.records?"Seleccioná una sección.":
            options.distribution && !options.subjects.length || options.phases && !options.ids.length || options.records && !options.entries.length?"Faltan entradas para una sección.":
            (options.phases || options.distribution) && !options.tables && !options.charts?"Elegí gráficas o tablas.":"";
        form.querySelector('[type="submit"]').disabled=!!error;
        $("#lineReportInfo").text(error || (rows?rows+" intervalos por "+({hour:"hora",day:"día",week:"semana",month:"mes"})[unit]:""));
        return {...options,unit,types:new Set(options.types),group:options.order==="group"};
    }
    form.onchange=update;
    update();
    form.onsubmit=event=>{
        event.preventDefault();
        const options=update(event);
        if (form.querySelector('[type="submit"]').disabled) return;
        if (!section && fields.mode.value==="custom") try {localStorage.setItem("lineSections",JSON.stringify(custom));} catch {}
        dialog.close();
        openLineReport(result,intervals,from,to,title,options);
    };
    dialog.showModal();
}

// Prepara un grafico para el ancho util A4, con altura height en pixeles.
function lineCanvas(height) {
    const canvas = document.createElement("canvas");
    canvas.width=1400;
    canvas.height=height;
    const ctx=canvas.getContext("2d");
    ctx.fillStyle="#fff";
    ctx.fillRect(0,0,1400,height);
    ctx.textBaseline="middle";
    ctx.font="24px Arial";
    return ctx;
}

// Redibuja las pistas de intervals a resolucion de impresion para from/to; points habilita marcadores.
function lineTimelinePlot(intervals,from,to,points) {
    const ctx=lineCanvas(480), left=132, width=1240;
    const visible=intervals.filter(item=>item.start<to && (item.point ? item.start>=from : item.end>from));
    // Posicion horizontal de time, limitada al periodo del informe.
    const x = time=>left+width*Math.max(0,Math.min(1,(time-from)/(to-from)));
    [4,0,1,2,3].forEach((subject,i)=>{
        const lane=visible.filter(item=>item.subject===subject), y=42+i*70;
        ctx.fillStyle="#243b44";
        ctx.fillText(["Fase R","Fase S","Fase T","Neutro","Red"][subject],28,y+14);
        ctx.fillStyle=reportPhaseInk(subject);
        ctx.beginPath();ctx.arc(11,y+14,8,0,2*Math.PI);ctx.fill();
        ctx.strokeStyle="#0003";ctx.stroke();
        ctx.fillStyle=eventHistoryColors.noData;
        ctx.fillRect(left,y,width,28);
        const states=lane.filter(item=>!item.point && (!item.current || item.state>1));
        for (const item of states.sort((a,b)=>a.state-b.state)) {
            const start=Math.min(x(item.start),left+width-3);
            ctx.fillStyle=eventHistoryColor(item);
            ctx.fillRect(start,y,Math.max(item.state>1?3:0,x(item.end)-start),28);
            if (hatchEventHistoryInterval(item)) {
                ctx.fillStyle="#ffffffaa";
                for (let pos=start;pos<x(item.end);pos+=9) ctx.fillRect(pos,y,3,28);
            }
        }
        if (!points) return;
        const markers=layoutEventHistoryPoints(lane.filter(item=>item.point),from,to,width/2);
        for (const marker of markers) {
            const at=left+Math.min(width-9,Math.max(9,marker.anchor*2));
            const colors=[...new Set(marker.items.map(eventHistoryColor))];
            const fill=ctx.createLinearGradient(at-9,0,at+9,0);
            colors.forEach((color,j)=>{fill.addColorStop(j/colors.length,color);fill.addColorStop((j+1)/colors.length,color);});
            ctx.fillStyle=fill;
            ctx.beginPath();ctx.moveTo(at-9,y-13);ctx.lineTo(at+9,y-13);ctx.lineTo(at,y-1);ctx.fill();
            if (marker.items.length>1) {
                ctx.fillStyle="#243b44";ctx.textAlign="center";
                ctx.fillText(String(marker.items.length),at,y-27,34);
                ctx.textAlign="left";
            }
        }
    });
    ctx.font="21px Arial";
    ctx.fillStyle="#456477";
    for (let i=0;i<=4;i++) {
        const time=new Date(from+(to-from-1)*i/4);
        ctx.textAlign=i===0?"left":i===4?"right":"center";
        ctx.fillText(time.toLocaleString("es-AR",{day:"2-digit",month:"2-digit",hour:"2-digit",minute:"2-digit",hourCycle:"h23"}),left+i*width/4,370,180);
    }
    ctx.textAlign="left";
    const states=[["normal","Normal"],["outage","Sin tensión"],["low","Baja V"],["high","Alta V"],
        ["abnormal","Red anormal"],["neutral","Neutro"],["current","Alta I"],["noData","Sin datos"]];
    const groups=[states];
    if (points) groups.push([["dip","DIP"],["swell","SWELL"],["pulse","Pico de corriente"]]);
    groups.forEach((entries,i)=>{
        const y=410+i*42;
        ctx.fillStyle="#135e65";ctx.font="bold 21px Arial";
        ctx.fillText(i?"Eventos":"Estados",4,y);
        ctx.font="21px Arial";
        const step=i?245:156;
        entries.forEach(([key,label],j)=>{
            const x=left+j*step;
            ctx.fillStyle=eventHistoryColors[key];
            if (i) {
                ctx.beginPath();ctx.moveTo(x,y-8);ctx.lineTo(x+20,y-8);ctx.lineTo(x+10,y+9);ctx.fill();
            } else ctx.fillRect(x,y-9,18,18);
            ctx.fillStyle="#243b44";ctx.fillText(label,x+25,y,step-32);
        });
    });
    return ctx.canvas.toDataURL();
}

// Genera el balance result con los registros intervals de from a to, titulo title y secciones options.
function openLineReport(result,intervals,from,to,title,options) {
    const tab = window.open("","_blank");
    if (!tab) return $("#eventStatisticsStatus").text("Permití abrir una pestaña para ver el informe.");
    tab.opener = null;
    const doc = tab.document, pages = [], type = "Estado de la red";
    const duration = formatEventStatisticsDuration;
    // Hereda la URL del documento para asignar el enlace local sin navegar a otra pagina.
    doc.open();
    doc.close();
    doc.documentElement.lang="es";
    const viewport=doc.createElement("meta");
    viewport.name="viewport";
    viewport.content="width=device-width,initial-scale=1";
    doc.head.append(viewport);
    doc.title = type+" · "+title;
    reportNode(doc.head,"style",reportSheetStyle);
    // Crea una hoja A4 del periodo con encabezado label.
    function sheet(label) {
        const page = reportNode(doc.body,"article");
        pages.push(page);
        const header = reportNode(page,"header");
        header.append(doc.importNode(document.querySelector(".powerBrandMark"),true));
        reportNode(reportNode(header,"b","POWER METER"),"small","ADE9000");
        reportNode(header,"span",type+" · "+label);
        reportNode(page,"h1","Balance de red · "+title);
        reportNode(page,"p","Desde "+formatEventHistoryTime(from)+" hasta "+formatEventHistoryTime(to-1));
        return page;
    }
    // Inserta la imagen src con descripcion alt y tamaño style en page.
    function plot(page,style,alt,src) {
        const image = reportNode(page,"img");
        image.alt = alt;
        image.className = style;
        image.src = src;
    }
    const model=lineTotalsModel(result,intervals,from,to,options.ids);
    // Comparte las mismas columnas de pantalla para los valores row y los filtros enabled.
    function pair(page,row,maxima,enabled) {
        drawLineTotals(page,row,maxima,enabled,options);
    }
    if (options.summary) {
        const page=sheet("Resumen"), host=document.querySelector("#lineBalance");
        if (options.timeline) plot(page,"lineTimeline","Línea temporal",lineTimelinePlot(intervals,from,to,true));
        reportNode(page,"h2",host.querySelector("p").textContent);
        const metrics=reportNode(page,"section");
        metrics.className="overview lineOverview";
        for (const field of host.querySelectorAll(".lineMetrics > div")) {
            const cell=reportNode(metrics,"div");
            for (const child of field.children) reportNode(cell,child.tagName==="B"?"b":"small",child.textContent);
        }
        if (options.charts || options.tables) pair(page,{values:model.totals},null,new Set(eventHistoryTypes.map(t=>t.key)));
        else reportNode(page,"p",host.querySelector(".linePoints")?.textContent || "");
        const notes=reportNode(page,"div");
        notes.className="lineNotes";
        for (const warning of host.querySelectorAll(":scope > small"))
            if (!warning.textContent.startsWith("Hasta ")) reportNode(notes,"p",warning.textContent);
        reportNode(notes,"p","Red reconstruida: "+duration(result.coverage)+". RST agrupa coincidencias por tipo (5 s para estados, 1 s para puntuales). El neutro se cuenta aparte. * Duración parcial.");
        if (options.timeline) reportNode(notes,"p","Gris: sin datos. Rayado: tramo incierto. El número sobre el triángulo indica registros superpuestos.");
    }
    // Agrega una fila de textos cells a table con celdas tag.
    function addRow(table,cells,tag="td") {
        const tr=reportNode(table,"tr");
        for (const text of cells) reportNode(tr,tag,String(text));
        return tr;
    }
    if (options.distribution) {
        const {subjects,unit}=options;
        const {types,result:stats}=lineDistribution(intervals,from,to,subjects,unit,options.types);
        const label="Distribución por "+({hour:"hora",day:"día",week:"semana",month:"mes"})[unit]+" · "+subjects.map(gridSubjectName).join(" + ");
        if (!types.length) reportNode(sheet(label),"p","Sin tipos seleccionados para estas entradas.");
        for (let i=0;types.length && i<stats.rows.length;i+=31) {
            const part=stats.rows.slice(i,i+31);
            const period=formatEventHistoryTime(part[0].start)+" al "+formatEventHistoryTime(part.at(-1).end-1);
            if (options.charts) {
                const page=sheet(label);
                reportNode(page,"h2",period);
                for (const [name,timed,time] of [["Cambios de estado",true],["Eventos puntuales",false],["Duración por estado",true,true]]) {
                    const series=types.filter(t=>!!t.timed===timed);
                    if (!series.length) continue;
                    reportNode(page,"h2",name);
                    plot(page,"lineBars",name,lineDistributionPlot(part,unit,series,time));
                }
            }
            // La tabla usa dos lineas por intervalo, mas si se parte una duracion larga.
            const size=part.length>21?Math.ceil(part.length/2):part.length;
            for (let j=0;options.tables && j<part.length;j+=size) {
                const block=part.slice(j,j+size);
                const page=sheet(label);
                reportNode(page,"h2",formatEventHistoryTime(block[0].start)+" al "+formatEventHistoryTime(block.at(-1).end-1));
                const table=reportNode(page,"table");
                table.className="lineData";
                const header=addRow(table,["Desde",...types.map(t=>t.name)],"th");
                types.forEach((t,i)=>markReport(header.cells[i+1],eventHistoryColors[t.key],t.timed?"stateMark":"pointMark"));
                for (const row of block) {
                    const tr=reportNode(table,"tr");
                    reportNode(tr,"td",lineDate(row.start,unit));
                    for (const type of types) {
                        const value=row.values[type.key], cell=reportNode(tr,"td",String(value.starts));
                        if (type.timed) reportNode(cell,"small",duration(value.durationMs)+(value.partial?" *":""));
                    }
                }
                reportNode(page,"p","Cantidad de inicios y tiempo acumulado en cada intervalo. * Duración parcial.").className="lineNotes";
            }
        }
    }
    if (options.phases) {
        let page;
        model.phases.forEach((row,i)=>{
            if (i%2===0) page=sheet("Análisis por fase");
            markReport(reportNode(page,"h2",gridSubjectName(row.id)),reportPhaseInk(row.id),"phaseHeading");
            if (row.available) pair(page,row,model.maxima,options.types);
            else reportNode(page,"p","Sin registros en el período.");
            if (i%2 || i===model.phases.length-1) reportNode(page,"p","Cada fase cuenta sus propios eventos. * Las duraciones excluyen tramos inciertos.").className="lineNotes";
        });
    }
    if (options.records) {
        const compact=options.order==="matrix";
        const entries=lineRecords(intervals,from,to,options).filter(r=>!compact || r.start>=from && (r.point || r.previous || r.state>1));
        const label=compact?"Cronología compacta":options.group?"Registros por entrada y tipo":"Registros cronológicos";
        if (!entries.length) reportNode(sheet(label),"p","Sin registros para los filtros seleccionados.");
        else if (compact) drawChronology(sheet(label),entries,null,()=>sheet(label),options.entries.includes(3));
        else {
            let page,table;
            for (const item of entries) {
                if (!table || table.getBoundingClientRect().bottom>page.getBoundingClientRect().bottom-160) {
                    page=sheet(label);
                    table=reportNode(page,"table");
                    table.className="lineRecords";
                    addRow(table,recordHeaders,"th");
                }
                const row=addRow(table,lineRecordCells(item,from,to));
                markReport(row.cells[1],reportPhaseInk(item.subject));
                markReportEvent(row.cells[2],item);
            }
        }
    }
    finishReport(tab,pages,{type,title,start:from,end:to,created:Date.now(),duration:duration(to-from)},previewLineReport);
}

// Reutiliza las paginas ya generadas en tab. El enlace id permite recargar desde la biblioteca.
function previewLineReport(tab,id) {
    const doc=tab.document;
    const nav=doc.createElement("nav");
    doc.body.prepend(nav);
    reportNode(doc.head,"style",`@media screen{
        nav{display:flex;gap:6px;justify-content:center;position:sticky;top:0;background:white;padding:8px;flex-wrap:wrap}
        nav>*{font:14px Arial;color:#135e65;padding:7px;border:1px solid #b4cbcc;background:white;border-radius:5px;text-decoration:none;cursor:pointer}
        article{zoom:var(--scale,1);margin:10px auto}}`);
    reportNode(nav,"a","Informes").href=new URL("report.html",document.baseURI).href;
    const zoom=reportNode(nav,"select");
    zoom.id="zoom";
    zoom.setAttribute("aria-label","Zoom del informe");
    for (const [value,name] of [["fit","Página completa"],["width","Ancho de página"],["1","100 %"],["1.5","150 %"],["2","200 %"]])
        reportNode(zoom,"option",name).value=value;
    reportNode(nav,"button","Imprimir").onclick=()=>tab.print();
    reportNode(nav,"button","Exportar").onclick=()=>downloadReport(id).catch(error=>tab.alert(error.message));
    setupReportZoom(tab);
    tab.history.replaceState(null,"",new URL("report.html?id="+id,document.baseURI).href);
}

// Formatea el inicio at del intervalo unit, incluida la hora en vistas horarias.
function lineDate(at,unit) {
    return new Date(at).toLocaleString("es-AR",{day:"2-digit",month:"2-digit",...(unit==="hour"?{hour:"2-digit",minute:"2-digit",hourCycle:"h23"}:{})});
}

// Dibuja columnas por intervalo de rows con fechas unit y series types, en tiempo si time es verdadero.
function lineDistributionPlot(rows,unit,types,time) {
    const ctx=lineCanvas(410), step=1250/rows.length;
    const value=(row,t)=>row.values[t.key][time?"durationMs":"starts"];
    const max=Math.max(1,...rows.flatMap(row=>types.map(t=>value(row,t))));
    ctx.font="22px Arial";
    for (let i=0;i<=4;i++) {
        const y=305-60*i,n=max*i/4;
        if (!time && !Number.isInteger(n) && max<4) continue;
        ctx.fillStyle="#dce5e8";ctx.fillRect(140,y,1250,2);
        ctx.fillStyle="#243b44";ctx.fillText(time?formatEventStatisticsDuration(n):String(n),0,y,133);
    }
    const stride=Math.ceil((unit==="hour"?150:70)/step);
    rows.forEach((row,i)=>{
        const x=140+step*i;
        types.forEach((t,j)=>{
            const h=value(row,t)*240/max,w=step*.84/types.length;
            ctx.fillStyle=eventHistoryColors[t.key];
            if (h) ctx.fillRect(x+step*.08+j*w,305-Math.max(2,h),w,Math.max(2,h));
        });
        if (!(i%stride)) {
            ctx.fillStyle="#243b44";
            ctx.textAlign="center";
            ctx.fillText(lineDate(row.start,unit),Math.min(unit==="hour"?1320:1360,x+step/2),341);
            ctx.textAlign="left";
        }
    });
    types.forEach((t,j)=>{
        const w=1390/types.length,x=5+w*j;
        ctx.fillStyle=eventHistoryColors[t.key];ctx.fillRect(x,378,20,20);
        ctx.fillStyle="#243b44";ctx.fillText(t.name,x+28,388,w-30);
    });
    return ctx.canvas.toDataURL();
}
