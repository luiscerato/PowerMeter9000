# Registro de consumo

Estado: el firmware monta el proveedor real en una tarea de almacenamiento, toma los acumulados del ADE y guarda un checkpoint por minuto si el reloj y la medicion estan validos. La API publica el ultimo checkpoint solo despues de releerlo y verificar su CRC.

## Distribucion prevista

Se toman 32 bloques de 128 KiB de la region del logger: 16 para el anillo rapido (un checkpoint de 512 bytes por minuto) y 16 para el archivo (un sector de 512 bytes cada 12 horas). En el mapa habitual se reservan los bloques 1967 a 1998; la preparacion inicial borra solo esa franja. Sin repuestos: un bloque retirado reduce la capacidad de su anillo. No se mueven el bloque de prueba, los bancos WebFS, Historico, FAST ni Wave. Los bloques malos de fabrica salen del bitmap de metadata existente; los retirados en uso quedan en NVS.

## Sector v1

Los campos son little-endian. El CRC32 IEEE cubre los 512 bytes, con su campo puesto a cero al calcularlo.

| Offset | Bytes | Campo |
| ---: | ---: | --- |
| 0 | 4 | Firma CNS1 |
| 4 | 1 | Version (1) |
| 5 | 1 | Tipo: archivo (1) o checkpoint (2) |
| 6 | 2 | Mapa de horas validas (12 bits, cero para checkpoint) |
| 8 | 4 | Inicio UTC del tramo de 12 horas, o timestamp del checkpoint |
| 12 | 12 | Ultimo reset de usuario: activa, reactiva y aparente; 0 = desconocido |
| 24 | 4 | Identidad no nula de la instancia de Consumo |
| 28 | 4 | CRC32 |
| 32 | 480 / 40 | Doce registros horarios en archivo, un registro en checkpoint |
| 72 | 4 | Secuencia del checkpoint; en archivo forma parte del segundo registro |

Cada registro almacena cinco acumulados del equipo y cinco del usuario como int32_t: activa R/S/T (Wh), reactiva total (varh) y aparente total (VAh), en ese orden. En archivo, el registro cero corresponde al cierre de la primera hora, no al inicio del sector. Los datos de una hora sin validar no se muestran aunque sus bytes sean cero.

## Indice y recuperacion

- El origen UTC es el inicio del primer tramo de 12 horas en uso. La consulta calcula el tramo respecto al origen y localiza el bloque en una tabla en RAM. Cada sector se valida de nuevo contra fecha, identidad y CRC.
- Un sector valido permite deducir el inicio logico de su bloque aunque los primeros sectores esten ilegibles. Retirar un bloque impide programarlo o borrarlo, pero no elimina su rango del indice. La tabla se actualiza despues de un borrado confirmado; las fechas de los demas bloques no cambian.
- El checkpoint mas reciente se elige por secuencia dentro de la instancia activa, nunca por el acumulado mas alto. Un sector parcial o de otra instancia no reemplaza al ultimo valido.
- Al remontar, la escritura continua en otro bloque sano, despues de borrarlo; no se reprograma un sector dudoso aunque se lea todo FF. El costo es perder espacio util al dejar incompleto el ultimo bloque tras cada arranque. Nunca se borra el bloque del ultimo checkpoint valido para abrir una nueva vuelta.
- Un fallo de transporte no se registra como bloque malo; un retiro confirmado se persiste antes de seguir escribiendo. El archivo programa su sector al cerrar el tramo; un cursor pendiente en NVS impide reintentar una posicion dudosa tras un apagado.
- Al arrancar, Consumo recupera su ultimo checkpoint y agrega el avance de la sesion nueva del ADE. Todavia no integra deltas del Historico anterior porque no se verifica su continuidad de forma automatica. El reset de usuario esta implementado en el anillo, pero no se expone desde la web en esta puesta en marcha.

## Descarga web

- GET /consumption/status es JSON chico. Informa ready:false hasta que se verifique el primer checkpoint. lastCheckpoint y sequence indican la ultima escritura confirmada, no solo la ultima medicion.
- GET /consumption/data?year=2026 devuelve sectores de 512 bytes en la instancia de X-Consumption-Epoch. En X-Consumption-Range van inicio y fin UTC del anio local, primer sector alineado, inicio del tramo provisional (0 si no existe), cantidad de sectores cerrados y si el anio es cacheable.
- El provisional, si existe, va primero. Despues van los cerrados en orden cronologico; 512 bytes FF indican un tramo faltante. Una lectura temporalmente no disponible no se convierte en FF: se reintenta o se interrumpe la transferencia.
- La web valida largo, version, fecha, instancia y CRC antes de guardar un anio cerrado en IndexedDB. Cada apertura de Consumo consulta el anio actual, sin persistirlo. La descarga mantiene dos sectores en RAM y la NAND trabaja fuera del callback HTTP.
