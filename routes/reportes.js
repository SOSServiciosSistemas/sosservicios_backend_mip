const express = require('express');
const router = express.Router();
const pool = require('../database');

// 1. Obtiene el Reporte MIP vinculado a una orden específica
router.get('/reportes-mip/:id_orden', async (req, res) => {
    try {
        const result = await pool.query('SELECT id_reporte, letra_formato, hora_inicio, hora_fin, detalles_ejecucion, fecha_reporte FROM reportes_mip WHERE id_orden = $1;', [req.params.id_orden]);
        if (result.rows.length > 0) res.json({ exito: true, reporte: result.rows[0] });
        else res.json({ exito: false, mensaje: 'Reporte no encontrado' });
    } catch (error) { res.status(500).json({ exito: false, error: 'Error BD' }); }
});

// 2. RUTA PARA CARGAR EL REPORTE FINAL (Une Orden, Cliente y Químicos)
router.get('/ordenes/:id/reporte-final', async (req, res) => {
    try {
        const { rows } = await pool.query(`
            SELECT o.id_orden, o.tipo_servicio, o.fecha_programada AS fecha_servicio, o.num_tratamiento, o.total_tratamientos, o.id_grupo, o.costo_total_tratamiento, o.costo AS costo_mesa, o.ingresos_cobrados, o.plagas_a_tratar, o.observaciones_mesa, r.hora_inicio AS hora_llegada, r.hora_fin AS hora_salida, u.nombre_completo AS nombre_tecnico, u.firma_digital AS firma_tecnico, r.detalles_ejecucion, c.nombre AS nombre_cliente, c.contacto AS persona_contacto, c.telefono, c.giro AS giro_comercial, ub.domicilio AS direccion_completa, ub.colonia, ub.ciudad, cp.costo_con_iva, cp.costo_sin_iva, cp.requiere_factura
            FROM ordenes_trabajo o 
            LEFT JOIN ubicaciones ub ON o.id_ubicacion = ub.id_ubicacion 
            LEFT JOIN clientes c ON ub.id_cliente = c.id_cliente 
            LEFT JOIN usuarios u ON o.id_tecnico = u.id_usuario 
            LEFT JOIN reportes_mip r ON o.id_orden = r.id_orden 
            LEFT JOIN control_pagos cp ON o.id_orden = cp.id_orden 
            WHERE o.id_orden = $1
        `, [req.params.id]);
        
        if (rows.length === 0) return res.status(404).json({ exito: false, error: 'Orden no encontrada' });

        const ordenData = rows[0];
        let productosJSON = [];
        ordenData.detalles_completos = {};
        
        if (ordenData.detalles_ejecucion) {
            const detalles = typeof ordenData.detalles_ejecucion === 'string' ? JSON.parse(ordenData.detalles_ejecucion) : ordenData.detalles_ejecucion;
            ordenData.acciones_realizadas = detalles.acciones_correctivas || '';
            ordenData.recomendaciones_seguimiento = detalles.indicaciones_proximas || '';
            productosJSON = detalles.tabla_productos || [];
            ordenData.detalles_completos = detalles; 
        }

        let productosEnriquecidos = [];
        for (const prod of productosJSON) {
            if (prod.clave_producto) {
                const resProd = await pool.query('SELECT nombre_comercial, ingrediente_activo, registro_sanitario, unidad_medida, tipo_quimico FROM productos_insumos WHERE clave_producto = $1', [prod.clave_producto]);
                if (resProd.rows.length > 0) {
                    const dbProd = resProd.rows[0];
                    productosEnriquecidos.push({
                        nombre_comercial: dbProd.nombre_comercial,
                        tipo_quimico: dbProd.tipo_quimico || '',
                        ingrediente_activo: dbProd.ingrediente_activo || dbProd.nombre_comercial,
                        registro_sanitario: dbProd.registro_sanitario || 'N/A',
                        dosis: prod.dosis || '',
                        litros_preparados: prod.litros_preparados || '',
                        gasto_real: prod.gasto_real || '',
                        cantidad_usada: prod.dosis || prod.gasto_real,
                        unidad_medida: dbProd.unidad_medida
                    });
                }
            } else {
                productosEnriquecidos.push({
                    nombre_comercial: prod.nombre_comercial || '',
                    ingrediente_activo: prod.ingrediente_activo || prod.nombre_comercial || '',
                    registro_sanitario: prod.registro_sanitario || 'N/A',
                    dosis: prod.dosis || '',
                    litros_preparados: prod.litros_preparados || '',
                    gasto_real: prod.gasto_real || '',
                    cantidad_usada: prod.dosis || prod.gasto_real || '',
                    unidad_medida: prod.unidad_medida || ''
                });
            }
        }

        // Obtener fecha tentativa del próximo servicio si aplica
        let proximoServicio = null;
        const numTratActual = parseInt(ordenData.num_tratamiento) || 1;
        const totTratActual = parseInt(ordenData.total_tratamientos) || 1;

        if (ordenData.id_grupo && totTratActual > 1 && numTratActual < totTratActual) {
            const resSig = await pool.query(
                'SELECT fecha_programada FROM ordenes_trabajo WHERE id_grupo = $1 AND num_tratamiento = $2 ORDER BY id_orden ASC LIMIT 1',
                [ordenData.id_grupo, numTratActual + 1]
            );
            if (resSig.rows.length > 0 && resSig.rows[0].fecha_programada) {
                proximoServicio = resSig.rows[0].fecha_programada;
            }
        }

        if (!proximoServicio && ordenData.id_orden) {
            const resSigUbic = await pool.query(`
                SELECT fecha_programada 
                FROM ordenes_trabajo 
                WHERE id_ubicacion = (SELECT id_ubicacion FROM ordenes_trabajo WHERE id_orden = $1)
                  AND id_orden != $1
                  AND fecha_programada > $2
                  AND estatus NOT IN ('Cancelado')
                ORDER BY fecha_programada ASC LIMIT 1
            `, [ordenData.id_orden, ordenData.fecha_servicio || new Date()]);
            if (resSigUbic.rows.length > 0 && resSigUbic.rows[0].fecha_programada) {
                proximoServicio = resSigUbic.rows[0].fecha_programada;
            }
        }

        if (!proximoServicio && ordenData.detalles_completos && ordenData.detalles_completos.fecha_proxima) {
            proximoServicio = ordenData.detalles_completos.fecha_proxima;
        }

        ordenData.fecha_proximo_servicio = proximoServicio;

        res.json({ exito: true, orden: ordenData, productos_utilizados: productosEnriquecidos });
    } catch (error) { res.status(500).json({ exito: false, error: 'Error del servidor' }); }
});

// 3. Registra el Reporte MIP, marca completada, registra cobranza y descuenta inventario
router.post('/reportes', async (req, res) => {
    const { id_orden, letra, hora_inicio, hora_fin, detalles, id_tecnico, monto_cobrado, tipo_pago, metodo_pago, requiere_factura } = req.body;
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const horaInicioSegura = hora_inicio ? hora_inicio : new Date().toISOString();
        const horaFinSegura = hora_fin ? hora_fin : new Date().toISOString();

        // 1. Asegurar firma del técnico/inspector si no viene explícita en los detalles
        let detallesFinal = detalles || {};
        if (typeof detallesFinal === 'string') {
            try { detallesFinal = JSON.parse(detallesFinal); } catch (e) {}
        }
        if (!detallesFinal.firma_inspector && id_tecnico) {
            const resTecFirma = await client.query('SELECT firma_digital FROM usuarios WHERE id_usuario = $1', [id_tecnico]);
            if (resTecFirma.rows.length > 0 && resTecFirma.rows[0].firma_digital) {
                detallesFinal.firma_inspector = resTecFirma.rows[0].firma_digital;
            }
        }

        // 2. Obtener datos de la orden actual
        const resOrden = await client.query(`
            SELECT id_orden, id_grupo, num_tratamiento, total_tratamientos, ingresos_cobrados, costo, costo_total_tratamiento
            FROM ordenes_trabajo WHERE id_orden = $1 FOR UPDATE
        `, [id_orden]);

        if (resOrden.rows.length === 0) {
            throw new Error('Orden no encontrada');
        }

        const ordenActual = resOrden.rows[0];
        const numTratamiento = parseInt(ordenActual.num_tratamiento) || 1;
        const totalTratamientos = parseInt(ordenActual.total_tratamientos) || 1;
        const esMultiTratamiento = Boolean(ordenActual.id_grupo && totalTratamientos > 1);

        // Si se envió monto_cobrado, usarlo; si no, conservar lo que tenía
        const montoRealCobrado = (monto_cobrado !== undefined && monto_cobrado !== null && monto_cobrado !== '')
            ? Math.max(0, parseFloat(monto_cobrado) || 0)
            : (parseFloat(ordenActual.ingresos_cobrados) || 0);

        const metodoPagoFinal = metodo_pago || tipo_pago || detallesFinal.metodo_pago || detallesFinal.tipo_pago || (montoRealCobrado > 0 ? 'Efectivo' : 'Sin Cobro / Pendiente');
        const requiereFacturaFinal = (requiere_factura !== undefined && requiere_factura !== null)
            ? Boolean(requiere_factura)
            : Boolean(detallesFinal.requiere_factura);
        detallesFinal.tipo_pago = metodoPagoFinal;
        detallesFinal.metodo_pago = metodoPagoFinal;
        detallesFinal.monto_cobrado = montoRealCobrado;
        detallesFinal.requiere_factura = requiereFacturaFinal;

        // Guardar reporte MIP
        await client.query(`INSERT INTO reportes_mip (id_orden, letra_formato, hora_inicio, hora_fin, detalles_ejecucion, fecha_reporte) VALUES ($1, $2, $3, $4, $5, timezone('America/Mexico_City', now()))`, [id_orden, letra, horaInicioSegura, horaFinSegura, JSON.stringify(detallesFinal)]);

        // 3. Marcar completada la orden, vincular id_tecnico y registrar el monto cobrado real en esta visita
        await client.query(`
            UPDATE ordenes_trabajo 
            SET estatus = 'Completado', ingresos_cobrados = $1, id_tecnico = COALESCE(id_tecnico, $2)
            WHERE id_orden = $3
        `, [montoRealCobrado, id_tecnico ? parseInt(id_tecnico) : null, id_orden]);

        // Actualizar control_pagos si existe
        try {
            await client.query(`
                UPDATE control_pagos
                SET monto_pagado = $1,
                    requiere_factura = COALESCE($2, requiere_factura),
                    fecha_actualizacion = timezone('America/Mexico_City', now())
                WHERE id_orden = $3
            `, [montoRealCobrado, requiere_factura !== undefined ? requiereFacturaFinal : null, id_orden]);
        } catch (errCp) {
            console.warn("Aviso al actualizar control_pagos desde reporte:", errCp.message);
        }

        // Registrar en pagos_servicios si hubo cobro en sitio
        if (montoRealCobrado > 0) {
            try {
                await client.query(`
                    INSERT INTO pagos_servicios (id_orden, id_cliente, id_grupo, monto, metodo_pago, referencia, fecha_pago, id_usuario_registra, notas)
                    VALUES ($1, (SELECT u.id_cliente FROM ordenes_trabajo o JOIN ubicaciones u ON o.id_ubicacion = u.id_ubicacion WHERE o.id_orden = $1), $2, $3, $4, 'Cobro al concluir servicio', timezone('America/Mexico_City', now()), $5, 'Cobrado en sitio por técnico')
                `, [id_orden, ordenActual.id_grupo || null, montoRealCobrado, metodoPagoFinal, id_tecnico ? parseInt(id_tecnico) : null]);
            } catch (errP) {
                console.warn("Aviso al registrar en pagos_servicios:", errP.message);
            }
        }

        // 4. Lógica de balance y cobranza para tratamientos multi-visita
        if (esMultiTratamiento) {
            const idGrupo = ordenActual.id_grupo;

            // Determinar costo total pactado del tratamiento
            let costoTotalTratamiento = parseFloat(ordenActual.costo_total_tratamiento);
            if (!costoTotalTratamiento || isNaN(costoTotalTratamiento) || costoTotalTratamiento <= 0) {
                const resOrden1 = await client.query(`
                    SELECT costo_total_tratamiento, costo, ingresos_cobrados 
                    FROM ordenes_trabajo 
                    WHERE id_grupo = $1 AND num_tratamiento = 1
                `, [idGrupo]);
                if (resOrden1.rows.length > 0) {
                    costoTotalTratamiento = parseFloat(resOrden1.rows[0].costo_total_tratamiento || resOrden1.rows[0].costo || resOrden1.rows[0].ingresos_cobrados || 0);
                } else {
                    costoTotalTratamiento = parseFloat(ordenActual.costo || ordenActual.ingresos_cobrados || 0);
                }
            }

            // Calcular total cobrado hasta ahora en todas las visitas completadas de este grupo
            const resTotalCobrado = await client.query(`
                SELECT COALESCE(SUM(ingresos_cobrados), 0) AS total_cobrado
                FROM ordenes_trabajo
                WHERE id_grupo = $1 AND estatus = 'Completado'
            `, [idGrupo]);

            const totalCobrado = parseFloat(resTotalCobrado.rows[0].total_cobrado) || 0;
            const nuevoSaldoPendiente = Math.max(0, costoTotalTratamiento - totalCobrado);

            // Buscar la siguiente visita pendiente en el grupo (num_tratamiento > numTratamiento)
            const resSiguiente = await client.query(`
                SELECT id_orden, num_tratamiento
                FROM ordenes_trabajo
                WHERE id_grupo = $1 AND estatus = 'Pendiente' AND num_tratamiento > $2
                ORDER BY num_tratamiento ASC
                LIMIT 1
            `, [idGrupo, numTratamiento]);

            if (resSiguiente.rows.length > 0) {
                const siguienteOrden = resSiguiente.rows[0];
                // A la siguiente orden pendiente se le asigna el saldo pendiente restante
                await client.query(`
                    UPDATE ordenes_trabajo
                    SET ingresos_cobrados = $1
                    WHERE id_orden = $2
                `, [nuevoSaldoPendiente, siguienteOrden.id_orden]);

                // A las demás visitas pendientes consecutivas se les asigna 0
                await client.query(`
                    UPDATE ordenes_trabajo
                    SET ingresos_cobrados = 0
                    WHERE id_grupo = $1 AND estatus = 'Pendiente' AND num_tratamiento > $2
                `, [idGrupo, siguienteOrden.num_tratamiento]);
            } else {
                // Si ya no hay siguiente visita pendiente o no hay más órdenes pendientes
                await client.query(`
                    UPDATE ordenes_trabajo
                    SET ingresos_cobrados = 0
                    WHERE id_grupo = $1 AND estatus = 'Pendiente'
                `, [idGrupo]);
            }
        }

        // 5. Descuento de inventario
        if (id_tecnico && detalles.tabla_productos && detalles.tabla_productos.length > 0) {
            const resAlmacen = await client.query(`SELECT id_almacen FROM almacenes WHERE id_tecnico = $1 AND tipo_almacen != 'General' LIMIT 1`, [id_tecnico]);
            if (resAlmacen.rows.length > 0) {
                const id_almacen_tecnico = resAlmacen.rows[0].id_almacen;
                for (const prod of detalles.tabla_productos) {
                    const gastoReal = parseFloat(prod.gasto_real) || 0;
                    if (gastoReal > 0) {
                        const resProducto = await client.query(`SELECT id_producto FROM productos_insumos WHERE clave_producto = $1`, [prod.clave_producto]);
                        if (resProducto.rows.length > 0) {
                            const id_producto = resProducto.rows[0].id_producto;
                            await client.query(`UPDATE inventario_actual SET cantidad_disponible = cantidad_disponible - $1 WHERE id_almacen = $2 AND id_producto = $3`, [gastoReal, id_almacen_tecnico, id_producto]);
                            await client.query(`INSERT INTO movimientos_inventario (id_producto, id_almacen_origen, tipo_movimiento, cantidad, id_usuario_registra, notas) VALUES ($1, $2, 'Consumo', $3, $4, $5)`, [id_producto, id_almacen_tecnico, gastoReal, id_tecnico, `Consumo en Reporte MIP - Orden #${id_orden}`]);
                        }
                    }
                }
            }
        }
        await client.query('COMMIT');
        res.json({ exito: true, mensaje: 'Reporte guardado con éxito' });
    } catch (error) { 
        await client.query('ROLLBACK'); 
        console.error('Error al guardar reporte:', error);
        res.status(500).json({ exito: false, error: 'Error BD: ' + error.message }); 
    } finally { 
        client.release(); 
    }
});

// 4. RUTA PARA RECIBIR Y GUARDAR EL PDF EN WINDOWS (Y ACTUALIZAR FIRMA SI SE ENVÍA)
router.post('/reportes/guardar-pdf', async (req, res) => {
    const { folio, pdfBase64, firma_cliente } = req.body;
    try {
        // Si se envió la firma del cliente, actualizar los detalles del reporte
        if (firma_cliente) {
            const resRep = await pool.query('SELECT detalles_ejecucion FROM reportes_mip WHERE id_orden = $1', [folio]);
            if (resRep.rows.length > 0) {
                let detalles = resRep.rows[0].detalles_ejecucion || {};
                if (typeof detalles === 'string') {
                    try { detalles = JSON.parse(detalles); } catch (e) {}
                }
                detalles.firma_cliente = firma_cliente;
                await pool.query('UPDATE reportes_mip SET detalles_ejecucion = $1 WHERE id_orden = $2', [JSON.stringify(detalles), folio]);
            }
        }

        let base64Puro = pdfBase64.includes(',') ? pdfBase64.split(',')[1] : pdfBase64;
        const fs = require('fs');
        const path = require('path');
        const folderPath = "C:\\UsuarioSOS\\ES SISTEMAS\\Formatos Prueba";
        
        if (!fs.existsSync(folderPath)) fs.mkdirSync(folderPath, { recursive: true });
        const filePath = path.join(folderPath, `Reporte_Folio_${folio}.pdf`);
        fs.writeFileSync(filePath, Buffer.from(base64Puro, 'base64'));
        
        res.json({ exito: true, ruta: filePath });
    } catch (error) { res.status(500).json({ exito: false, error: 'Error escribiendo PDF' }); }
});

// 5. RUTA PARA GUARDAR LA FIRMA DEL CLIENTE EN DETALLES DEL REPORTE
router.put('/reportes/:id/firma-cliente', async (req, res) => {
    const { firma_cliente } = req.body;
    try {
        const resRep = await pool.query('SELECT detalles_ejecucion FROM reportes_mip WHERE id_orden = $1', [req.params.id]);
        if (resRep.rows.length === 0) {
            return res.status(404).json({ exito: false, error: 'Reporte no encontrado' });
        }
        let detalles = resRep.rows[0].detalles_ejecucion || {};
        if (typeof detalles === 'string') {
            try { detalles = JSON.parse(detalles); } catch (e) {}
        }
        detalles.firma_cliente = firma_cliente;
        await pool.query('UPDATE reportes_mip SET detalles_ejecucion = $1 WHERE id_orden = $2', [JSON.stringify(detalles), req.params.id]);
        res.json({ exito: true, mensaje: 'Firma de cliente guardada exitosamente' });
    } catch (error) {
        console.error("Error al guardar firma del cliente:", error);
        res.status(500).json({ exito: false, error: error.message });
    }
});

module.exports = router;