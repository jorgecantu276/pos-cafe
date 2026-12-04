# POS Smoothies en Windows

> Procedimiento del paquete local, no prueba de una tienda desplegada. El propietario identifica solo Café como producto en vivo. Consultar [plan de Smoothies](products/smoothies.md) y verificar el paquete exacto antes de inscripción o actualización.

El POS, las ventas, el recetario y las fotos del catálogo quedan en la PC de caja. La candidata integra el acceso desde Safari en el iPad por la red Wi‑Fi del local. La aceptación del paquete exacto y de los equipos reales sigue pendiente. POS y formulario de menú son componentes del mismo producto Smoothies.

## Preparar la caja local

1. En una PC Windows x64 instala [Docker Desktop](https://docs.docker.com/desktop/setup/install/windows-install/) con el motor Linux de WSL 2. Abre Docker Desktop una vez con la cuenta de Windows de caja y completa su inicio. Ten internet para este paso y para la primera descarga de las imágenes.
2. Descomprime el paquete y abre **Instalar POS Smoothies.cmd**. Cuando te lo pida, crea una contraseña para el usuario `admin` de al menos 6 caracteres. Conserva esa contraseña.
3. Abre **POS Smoothies** desde el escritorio. El acceso directo inicia Docker, reanuda la base local y abre el navegador. La versión instalada incluye su propio Node y la aplicación compilada. El instalador genera la configuración de Supabase, las claves y las rutas de respaldo.

## Abrir la caja a diario

Haz clic en **POS Smoothies** y entra con tu usuario. Al iniciar sesión con la cuenta de Windows de caja, el servidor abre en segundo plano, inicia Docker Desktop si hace falta y espera a que responda la base local. El acceso directo reutiliza el servidor si ya está listo. Si el servidor sigue sin abrir, revisa `servidor-error.log` en `%LOCALAPPDATA%\POS Smoothies\diagnostico`. En la primera instalación, la impresión funciona en modo simulado. Prueba el papel y las colas de la impresora del negocio antes de habilitar la impresión física.

En **Configuración → Respaldos** puedes comprobar el último respaldo automático y descargarlo. La copia cifrada incluye ventas, cortes, recetario, catálogo, conteos, fotos subidas al catálogo y registro local de impresión. Usa **Subir foto** para que se vea y se respalde sin internet. Guarda una copia fuera de la PC y su clave por separado. La clave está en `%LOCALAPPDATA%\POS Smoothies\clave\recuperacion.key`. Antes de apagar la PC al terminar el turno, comprueba que el último respaldo corresponde a ese cierre.

### Actualizaciones automaticas

El instalador deja las actualizaciones activadas para el canal piloto de POS Smoothies. La caja consulta versiones firmadas cada 15 minutos cuando hay internet. Si la conexion falla, conserva la version instalada y permite trabajar con la base local.

La version nueva se descarga aparte mientras la caja funciona. Solo se activa despues de cerrar el turno, confirmar las entregas y resolver pagos o impresiones pendientes. La caja comprueba ese estado cada 10 segundos cuando ya hay un paquete preparado. El servidor cambia de version y la pantalla vuelve a cargar. No se necesita descargar otro instalador para una actualizacion compatible.

La firma del publicador, el producto, el canal, la version y los archivos deben coincidir. La caja no acepta versiones anteriores ni paquetes que cambian el contrato de la base. La configuracion privada, las fotos, los respaldos y los diarios de impresion conservan sus rutas. Si el servidor nuevo no abre correctamente, se recupera la version anterior y esa version fallida no se vuelve a intentar automaticamente. No se restauran copias antiguas de la base ni del diario.

Los registros de soporte estan en `%LOCALAPPDATA%\POS Smoothies\diagnostico\actualizaciones.log`. La clave publica y la politica inicial se guardan en la carpeta privada `actualizaciones`; instalar o descargar otra version no reemplaza esa confianza. Soporte puede pausar nuevas descargas cambiando `enabled` a `false` en `actualizaciones\policy.json` y reiniciando la caja con el turno cerrado. Las actualizaciones que cambian el esquema siguen el procedimiento de mantenimiento con respaldo previo.

### Mantenimiento y recuperacion

- Para reparar el acceso directo de la misma versión, vuelve a ejecutar **Instalar POS Smoothies.cmd**. Las ventas y fotos residen en los volúmenes locales de Supabase. Conserva la carpeta privada `%LOCALAPPDATA%\POS Smoothies`, incluidas las versiones y los respaldos.
- Las versiones compatibles llegan mediante el actualizador. Para una reparacion manual, cierra el turno, comprueba el respaldo y cierra las pestañas de caja. Desde PowerShell ejecuta `powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$env:LOCALAPPDATA\POS Smoothies\Launch-Smoothies.ps1" -Stop` y abre el instalador revisado. Si esa misma version sigue abierta, el instalador conserva la caja sin modificar sus archivos. Las versiones que cambian el esquema requieren respaldo y migracion por soporte. En el menu **Inicio**, **Diagnostico POS Smoothies** muestra la version, el espacio libre y el estado del respaldo. Los registros estan en `%LOCALAPPDATA%\POS Smoothies\diagnostico`.
- Para recuperar, mantén cerrada la caja y prepara una instancia vacía con el mismo contrato del respaldo. Los comandos de recuperación se ejecutan con el `node.exe` incluido en el paquete y los scripts de su carpeta `app`. Primero ejecuta `prepare-local.mjs --restore-empty` con el archivo `instalacion.env` del destino. Luego ejecuta `restore-local.mjs ARCHIVO.posbackup CLAVE DESTINO.json`. El JSON privado contiene `database` (conexión a `supabase_admin` en el PostgreSQL local), `api` (`http://127.0.0.1:58000`), `serviceKey` (del destino), `printDirectory` (ruta absoluta nueva) y `confirmEmptyTarget` (`RESTORE EMPTY LOCAL POS`). Configura la misma carpeta de impresión al reabrir la caja. Para una copia antigua que contiene solo la base, usa `restore-business.mjs` y conserva por separado los archivos originales.

## Importar el formulario

En **Catálogo → Importar formulario de smoothies**, abre `menu-smoothies.json`, el archivo que se obtiene en **Revisar → Compartir mis datos**. Revisa los productos, sus extras y el tipo de cada extra. Confirma con el formulario completo. Las presentaciones y los extras importados conservan sus identificadores al corregir el formulario. Si dejas de incluir un producto o extra que habías importado, queda inactivo. Reenviar el mismo contenido ya aplicado no lo vuelve a cargar ni restaura una versión anterior.

## Cobrar en pesos y dólares

En **Cobrar**, elige **MXN**, **USD** o **MXN + USD**. La diferencia y el cambio aparecen en MXN. El administrador puede guardar el tipo de cambio desde **Administración → Caja**, incluso con el turno abierto. Los cobros nuevos usan el valor guardado y cada ticket conserva su propio tipo de cambio. El arqueo usa una tasa estable en el turno para contar el efectivo.

En **Catálogo → Conteo de apertura**, pulsa **Contar** en cada insumo y registra la cantidad física antes de abrir. Usa `0` cuando hayas confirmado que no hay existencias. La cifra prevista sigue visible como referencia. Si corriges la unidad en el formulario, vuelve a contar ese insumo en la nueva unidad.

En **Catálogo → Extras**, usa **Nuevo extra** o **Editar**, marca los productos en los que lo ofrecerás y guarda. Puedes asignar un extra a un producto inactivo antes de publicarlo. Cuando importas un formulario corregido, las asignaciones de los extras que trae se actualizan con esa versión.

En **Catálogo → Especial de la semana**, elige un smoothie activo y guarda. La tarjeta aparece arriba del menú de caja y abre la preparación. Para rotar el especial, elige otro producto o selecciona **Sin especial**. El vaso toma un color según el nombre del smoothie y la preparación muestra los extras asignados a ese producto.

Abre **Recetario** para guardar ingredientes, cantidades, preparación y notas. **Hacer otra prueba** copia la versión anterior para ajustarla sin perder el historial.

Si no se confirma un guardado, usa **Revisar prueba pendiente**, incluso después
de cerrar y volver a abrir la página. Ese paso comprueba la misma prueba; no
crees otra para recuperar un resultado incierto. Esta recuperación pertenece al
candidato revisado y requiere su entrega aceptada antes de usarse en el negocio.

## Acceso desde Safari en el iPad

Ella selecciona productos, usa el recetario y cobra desde Safari en el iPad. La PC conserva la aplicación, Supabase, las fotos, los respaldos y el diario de impresión. El frente HTTPS se configura con una dirección privada de esa PC; el navegador utiliza el mismo origen para sus solicitudes.

Consulta la [configuración LAN y aceptación](smoothies-lan.md). El instalador prepara la configuración privada y el certificado; se acepta su autoridad en los dispositivos. Usa la misma dirección HTTPS en la PC y en el iPad. Tras esta actualización se requiere iniciar sesión una vez con la nueva cookie específica de Smoothies; las operaciones pendientes conservan su identidad y cuenta.

Con los dos equipos en la red del local, desconecta la salida del router a internet sin apagar su Wi‑Fi. **Desde el iPad**, selecciona una bebida y sus extras, cobra en efectivo y comprueba el cambio y el folio guardado en la PC. Desconecta/reconecta el iPad y reabre la sesión: debe permanecer una sola venta y conservarse el inventario y el recetario. Prueba también el arranque después de reiniciar Windows. El pago con tarjeta se registra después de aprobarlo en la terminal.

La integración pertenece al candidato revisado. La aceptación en la PC y el iPad del negocio sigue pendiente; los ensayos sintéticos no la sustituyen.

## Ticket Bluetooth de 58 mm

Empareja la impresora en Windows y confirma con una prueba en papel cuál es su puerto COM saliente. En la carpeta privada de datos de POS Smoothies crea `impresora-bluetooth.txt` con el puerto en una línea, por ejemplo `COM4`. Cierra y vuelve a abrir el POS para aplicar el ajuste.

## Ticket USB de 58 mm

Conecta la impresora con un cable USB de datos. Verifica la impresora presente,
su identificador completo `USBPRINT` y el puerto de su cola local de Windows.
La cola debe usar un solo puerto USB y aceptar datos RAW. En la carpeta privada
de datos de POS Smoothies crea `impresora-usb.json` con los cuatro valores
verificados en esa PC. Este ejemplo muestra el formato y nombres ficticios.

```json
{
  "queue": "Tickets del local",
  "port": "USB001",
  "driver": "Generic / Text Only",
  "deviceInstanceId": "USBPRINT\\MODELO1234\\IDENTIFICADOR"
}
```

Cierra y vuelve a abrir el POS para aplicar el ajuste. Con ese archivo se usa
solo la cola USB. Comprueba en papel un ticket y un corte desde el POS antes de
aceptar la instalación. Si cambia el puerto o el dispositivo, verifica la
identidad antes de volver a configurar o recuperar copias pendientes.

Las ventas y los cortes nuevos usan el diseño gráfico de Lumma Fresh en 384
puntos. La PC prepara el diseño con las fuentes de Windows antes de abrir la
cola. Si faltan archivos o fuentes, el comprobante queda pendiente para
revisar. Si un comprobante válido rebasa el tamaño gráfico, la PC conserva su
contenido completo en formato de texto y registra el motivo. Los comprobantes
anteriores conservan su formato guardado.

Desde Safari, cobra una venta de prueba y comprueba el folio en papel. **Impresión → Ticket del cliente** muestra el estado del envío. Si el estado indica que la salida está por comprobar, revisa el papel antes de solicitar otra copia.
