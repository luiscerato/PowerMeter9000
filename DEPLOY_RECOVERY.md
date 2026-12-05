# Recuperacion y publicacion local

Usar la LAN, no el tunel. Mantener el guardado como esta y no formatear la NAND para recuperar la web.

1. Despues del reinicio normal, consultar el medidor y confirmar que responde:

   ```powershell
   Invoke-RestMethod http://192.168.1.90/manager/status
   ```

2. Subir primero el firmware. El firmware anterior no reconoce la carga nueva por paginas.

   ```powershell
   pio run -e ota -t upload
   node tools/upload_webfs.cjs http://192.168.1.90 .pio/build/webfs.fs32 --check
   ```

3. Si hay una web valida, probar la cancelacion antes de publicar. Esta prueba escribe en el banco alternativo, pero no activa esa imagen ni toca el banco que se esta sirviendo:

   ```powershell
   node tools/upload_webfs.cjs http://192.168.1.90 .pio/build/webfs.fs32 --test-cancel 8
   ```

   Verificar que el banco actual no cambia, la web sigue sirviendo y MQTT vuelve a responder si estaba conectado. Si falla, no hacer el paso siguiente.

4. Publicar y verificar el cambio de banco:

   ```powershell
   node tools/upload_webfs.cjs http://192.168.1.90 .pio/build/webfs.fs32 --upload
   ```

   La alternativa manual es abrir /recovery y elegir el mismo archivo webfs.fs32. No usar el POST antiguo de la imagen entera.

## Artefactos y limites

- Firmware: .pio/build/ota/firmware.bin, generado con pio run -e ota.
- WebFS: .pio/build/webfs.fs32, generado con node tools/build_webfs.js.
- El firmware con el productor de Consumo reserva 4 MiB dentro del logger y prepara solo esa franja la primera vez. No se toca Historico, FAST, Wave ni WebFS. Verificar /consumption/status con ready:true y dos secuencias consecutivas separadas por 60 segundos.
