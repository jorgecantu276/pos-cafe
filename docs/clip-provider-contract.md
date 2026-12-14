# Contrato de pruebas de Clip PinPad

Este documento separa la documentación del proveedor, observaciones del comercio y supuestos. Los ensayos deben ser sintéticos y no contactar ni cobrar al comercio.

| Caso | Fuente / evidencia | Qué debe probarse |
| --- | --- | --- |
| Crear intención | [Clip: crear pago](https://developer.clip.mx/reference/post_payment-1) | POST con referencia, importe, serial y preferencias; un 200 confirma creación, no una venta cobrada. No reenviar una intención con resultado incierto. |
| Disponibilidad | [Clip: health check](https://developer.clip.mx/reference/health-check) | Terminal inactiva/ocupada y `ERR10_04`; el estado puede cambiar entre consulta y POST. No inferir el resultado de un cobro anterior a partir del estado del lector. |
| Notificación | [Clip: PinPad](https://developer.clip.mx/reference?page=cp-pdv-i) | `PINPAD_INTENT_STATUS_CHANGED` trae un ID, no la confirmación financiera; consultar GET autenticado. Probar duplicados, pérdida, retraso, reordenamiento y llegada durante una liquidación. |
| Detalle | [Clip: consultar pago](https://developer.clip.mx/reference/get_payment) | `Pinpad-Include-Detail: true`; puede haber varias transacciones y páginas. El ejemplo oficial no autoriza asumir que una fila aislada representa el total. Probar falta de detalle, varias filas, discrepancias y reembolsos. |
| Cancelación | [Clip: eliminar intención](https://developer.clip.mx/reference/delete_payment-pinpad-request-id-1) | DELETE solo funciona antes de que la terminal recoja el intento; un timeout o error de cancelación no demuestra que no hubo cargo. |
| Cobro manual | [Clip: respuesta de soporte](https://developer.clip.mx/discuss/6ab5bb6aa985800d89da0284) | Los pagos iniciados directamente en la terminal no generan el webhook del intento de API. Conservar comprobante y conciliar de manera separada. |
| Puntos BBVA | Una respuesta observada en el comercio: tarjeta 211.21 + lealtad 13.79 = total 225.00 | Probar únicamente el formato observado con datos sintéticos. La documentación pública consultada no define `loyalty.apply`, `spent_points` ni sus importes para el pago 100 % con puntos; no inventar esa semántica ni asumir que las sumas son siempre válidas. |
| Propina, cuotas, DCC y división | [Clip: preferencias](https://developer.clip.mx/reference/post_payment-1) | La configuración actual solicita desactivarlos. Una respuesta inesperada no debe descartarse ni confundirse con una aprobación normal; conservar identidad y conciliar. |

Un test simulado demuestra el comportamiento del POS para sus datos de entrada, no que el proveedor nunca emita otro formato. Cada cambio de contrato exige ejemplos de Clip o confirmación de soporte, una prueba negativa, una recuperación que no repita el cargo y una prueba del turno/corte. El SDK Android y Checkout son productos distintos: sus códigos, encabezados y garantías no se trasladan automáticamente a PinPad REST.
