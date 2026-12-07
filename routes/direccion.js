const express = require('express');
const router = express.Router();
const pool = require('../database');
const { autenticarToken, autorizarRoles } = require('../middleware/auth');

// Blindaje: Solo roles autorizados pueden consultar reportes de Dirección
router.use('/direccion', autenticarToken, autorizarRoles('Direccion', 'Admin', 'Administrador'));

const CATEGORIAS_SERVICIO = [
    { key: 'aplicacion_mip', label: 'A) Aplicación MIP' },
    { key: 'roedores', label: 'B) Roedores' },
    { key: 'diagnostico', label: 'H) Diagnóstico' },
    { key: 'dispositivos_luz', label: 'D) Dispositivos de Luz' },
    { key: 'inspeccion_diagnostico', label: 'E) Inspección / Diagnóstico' },
    { key: 'otros', label: 'C) Otros' },
    { key: 'reincidencia_garantia', label: 'F) Reincidencia / Garantía' }
];

function normalizarTexto(txt) {
    return (txt || '')
        .toString()
        .toLowerCase()
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .trim();
}

function clasificarServicio(orden) {
    const tipo = normalizarTexto(orden.tipo_servicio);
    const sub = normalizarTexto(orden.subtipo_monitoreo || orden.subtipo_servicio);
    const letra = normalizarTexto(orden.letra_formato);

    if (tipo.includes('aplicacion')) return 'aplicacion_mip';
    if (tipo.includes('monitoreo')) {
        if (sub.includes('luz') || letra === 'luz') return 'dispositivos_luz';
        return 'roedores';
    }
    if (tipo.includes('diagnostico')) return 'diagnostico';
    if (tipo.includes('inspeccion')) return 'inspeccion_diagnostico';
    if (tipo.includes('garantia') || tipo.includes('reincidencia')) return 'reincidencia_garantia';
    return 'otros';
}

function getMexicoParts(dateInput) {
    if (!dateInput) return null;
    const d = new Date(dateInput);
    if (isNaN(d.getTime())) return null;
    const parts = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'America/Mexico_City',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit'
    }).formatToParts(d);

    const year = parseInt(parts.find(p => p.type === 'year')?.value, 10);
    const month = parseInt(parts.find(p => p.type === 'month')?.value, 10);
    const day = parseInt(parts.find(p => p.type === 'day')?.value, 10);
    if (!year || !month) return null;

    return {
        year,
        month,
        day,
        ym: `${year}-${String(month).padStart(2, '0')}`,
        ymd: `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`
    };
}

function redondear2(num) {
    return Math.round((Number(num) + Number.EPSILON) * 100) / 100;
}

// GET /api/direccion/resumen-mensual?anio=2026&mes=12&incluir_programados=false
router.get('/direccion/resumen-mensual', async (req, res) => {
    try {
        const ahoraMX = getMexicoParts(new Date());
        const anio = parseInt(req.query.anio, 10) || ahoraMX.year;
        const mes = parseInt(req.query.mes, 10) || ahoraMX.month;
        const incluirProgramados = req.query.incluir_programados === 'true';

        if (mes < 1 || mes > 12 || anio < 2000 || anio > 2100) {
            return res.status(400).json({ exito: false, error: 'Parámetros de año o mes inválidos.' });
        }

        const targetYM = `${anio}-${String(mes).padStart(2, '0')}`;

        // 1. Obtener todas las órdenes no canceladas con datos de cliente, reporte y control de pagos
        const resOrdenes = await pool.query(`
            SELECT o.id_orden, o.id_ubicacion, o.id_tecnico, o.fecha_programada,
                   o.tipo_servicio, o.subtipo_servicio, o.subtipo_monitoreo,
                   o.estatus, o.costo, o.costo_total_tratamiento, o.ingresos_cobrados,
                   o.num_tratamiento, o.total_tratamientos, o.id_grupo,
                   c.id_cliente, c.nombre AS nombre_cliente,
                   r.letra_formato, r.fecha_reporte,
                   cp.costo_con_iva, cp.costo_sin_iva
            FROM ordenes_trabajo o
            LEFT JOIN ubicaciones u ON o.id_ubicacion = u.id_ubicacion
            LEFT JOIN clientes c ON u.id_cliente = c.id_cliente
            LEFT JOIN reportes_mip r ON o.id_orden = r.id_orden
            LEFT JOIN control_pagos cp ON o.id_orden = cp.id_orden
            WHERE o.estatus != 'Cancelado'
            ORDER BY o.fecha_programada ASC, o.id_orden ASC;
        `);

        // 2. Obtener todos los pagos registrados
        const resPagos = await pool.query(`
            SELECT p.id_pago, p.id_orden, p.id_cliente, p.id_grupo, p.monto,
                   p.metodo_pago, p.referencia, p.fecha_pago, p.notas,
                   c.nombre AS nombre_cliente,
                   o.tipo_servicio
            FROM pagos_servicios p
            LEFT JOIN ordenes_trabajo o ON p.id_orden = o.id_orden
            LEFT JOIN ubicaciones ub ON o.id_ubicacion = ub.id_ubicacion
            LEFT JOIN clientes c ON COALESCE(p.id_cliente, ub.id_cliente) = c.id_cliente
            ORDER BY p.fecha_pago ASC, p.id_pago ASC;
        `);

        const aniosDisponibles = new Set([ahoraMX.year, anio]);
        const ordenesConPagoRegistrado = new Set();

        // Mapear pagos por orden y detectar años disponibles
        const pagosPorOrden = new Map();
        const pagosPorGrupo = new Map();

        resPagos.rows.forEach(p => {
            const monto = parseFloat(p.monto) || 0;
            if (monto <= 0) return;
            const fechaParts = getMexicoParts(p.fecha_pago);
            if (!fechaParts) return;
            aniosDisponibles.add(fechaParts.year);

            if (p.id_orden) ordenesConPagoRegistrado.add(p.id_orden);

            const pagoObj = {
                id_pago: p.id_pago,
                id_orden: p.id_orden,
                id_grupo: p.id_grupo,
                id_cliente: p.id_cliente,
                nombre_cliente: p.nombre_cliente || 'Cliente sin nombre',
                monto,
                metodo_pago: p.metodo_pago || 'Efectivo',
                referencia: p.referencia || '',
                fecha_pago: p.fecha_pago,
                ymd: fechaParts.ymd,
                ym: fechaParts.ym,
                tipo_servicio: p.tipo_servicio || '',
                es_sintetico: false
            };

            if (p.id_grupo) {
                const keyG = `G_${p.id_grupo}`;
                if (!pagosPorGrupo.has(keyG)) pagosPorGrupo.set(keyG, []);
                pagosPorGrupo.get(keyG).push(pagoObj);
            } else if (p.id_orden) {
                const keyO = `O_${p.id_orden}`;
                if (!pagosPorOrden.has(keyO)) pagosPorOrden.set(keyO, []);
                pagosPorOrden.get(keyO).push(pagoObj);
            }
        });

        // Inicializar filas del resumen por categoría
        const resumenMap = {};
        CATEGORIAS_SERVICIO.forEach(cat => {
            resumenMap[cat.key] = {
                key: cat.key,
                servicio: cat.label,
                cantidad: 0,
                venta: 0,
                pago: 0,
                saldo: 0
            };
        });

        // Agrupar órdenes en cuentas (individuales o grupo multi-tratamiento)
        const cuentasMap = new Map();

        resOrdenes.rows.forEach(o => {
            const fechaRef = o.fecha_reporte || o.fecha_programada;
            const fechaParts = getMexicoParts(fechaRef);
            if (fechaParts) aniosDisponibles.add(fechaParts.year);

            const esMulti = Boolean(o.id_grupo && parseInt(o.total_tratamientos, 10) > 1);
            const cuentaKey = esMulti ? `G_${o.id_grupo}` : `O_${o.id_orden}`;
            const categoria = clasificarServicio(o);

            const ordenNorm = {
                ...o,
                categoria,
                fechaRef,
                ymServicio: fechaParts ? fechaParts.ym : null,
                ymdServicio: fechaParts ? fechaParts.ymd : null
            };

            // Contabilizar CANTIDAD de servicios en el mes seleccionado
            const estatusValido = incluirProgramados || o.estatus === 'Completado';
            if (ordenNorm.ymServicio === targetYM && estatusValido) {
                resumenMap[categoria].cantidad += 1;
            }

            if (!cuentasMap.has(cuentaKey)) {
                cuentasMap.set(cuentaKey, {
                    key: cuentaKey,
                    esMulti,
                    id_grupo: o.id_grupo,
                    id_cliente: o.id_cliente,
                    nombre_cliente: o.nombre_cliente || 'Cliente sin nombre',
                    ordenes: []
                });
            }
            cuentasMap.get(cuentaKey).ordenes.push(ordenNorm);

            // Agregar pago sintético histórico si fue completado con ingresos_cobrados sin fila en pagos_servicios
            if (o.estatus === 'Completado' && !ordenesConPagoRegistrado.has(o.id_orden)) {
                const cobradoHist = parseFloat(o.ingresos_cobrados) || 0;
                if (cobradoHist > 0 && fechaParts) {
                    const pagoSint = {
                        id_pago: null,
                        id_orden: o.id_orden,
                        id_grupo: o.id_grupo,
                        id_cliente: o.id_cliente,
                        nombre_cliente: o.nombre_cliente || 'Cliente sin nombre',
                        monto: cobradoHist,
                        metodo_pago: 'Efectivo en Servicio',
                        referencia: '',
                        fecha_pago: fechaRef,
                        ymd: fechaParts.ymd,
                        ym: fechaParts.ym,
                        tipo_servicio: o.tipo_servicio || '',
                        es_sintetico: true
                    };
                    if (esMulti) {
                        if (!pagosPorGrupo.has(cuentaKey)) pagosPorGrupo.set(cuentaKey, []);
                        pagosPorGrupo.get(cuentaKey).push(pagoSint);
                    } else {
                        if (!pagosPorOrden.has(cuentaKey)) pagosPorOrden.set(cuentaKey, []);
                        pagosPorOrden.get(cuentaKey).push(pagoSint);
                    }
                }
            }
        });

        let saldoAnterior = 0;
        let abonoAnterior = 0;

        // Listas inferiores: COBRANZA (pagos del mes) y SALDO ACTUAL (clientes con deuda)
        const cobranzaPorCliente = new Map();
        const saldoPorCliente = new Map();

        function registrarCobranzaCliente(pago, esAbonoPrevio) {
            const cliKey = pago.id_cliente ? `C_${pago.id_cliente}` : `N_${normalizarTexto(pago.nombre_cliente)}`;
            if (!cobranzaPorCliente.has(cliKey)) {
                cobranzaPorCliente.set(cliKey, {
                    id_cliente: pago.id_cliente || null,
                    nombre: pago.nombre_cliente || 'Cliente sin nombre',
                    pago: 0,
                    abono_anterior: 0,
                    folios: new Set(),
                    metodos: new Set()
                });
            }
            const item = cobranzaPorCliente.get(cliKey);
            item.pago += pago.monto;
            if (esAbonoPrevio) item.abono_anterior += pago.monto;
            if (pago.id_orden) item.folios.add(String(pago.id_orden));
            if (pago.metodo_pago) item.metodos.add(pago.metodo_pago);
        }

        function registrarSaldoCliente(cuenta, saldoMonto, primaryOrden) {
            if (saldoMonto <= 0.009) return;
            const cliKey = cuenta.id_cliente ? `C_${cuenta.id_cliente}` : `N_${normalizarTexto(cuenta.nombre_cliente)}`;
            if (!saldoPorCliente.has(cliKey)) {
                saldoPorCliente.set(cliKey, {
                    id_cliente: cuenta.id_cliente || null,
                    nombre: cuenta.nombre_cliente || 'Cliente sin nombre',
                    saldo: 0,
                    folios: [],
                    ultimo_ym: primaryOrden.ymServicio || ''
                });
            }
            const item = saldoPorCliente.get(cliKey);
            item.saldo += saldoMonto;
            item.folios.push(String(primaryOrden.id_orden));
            if (primaryOrden.ymServicio && primaryOrden.ymServicio > item.ultimo_ym) {
                item.ultimo_ym = primaryOrden.ymServicio;
            }
        }

        // Procesar cada cuenta para VENTA, PAGO, SALDO del mes, SALDO ANT, ABONO y SALDO ACTUAL
        for (const cuenta of cuentasMap.values()) {
            cuenta.ordenes.sort((a, b) => {
                const ntA = parseInt(a.num_tratamiento, 10) || 0;
                const ntB = parseInt(b.num_tratamiento, 10) || 0;
                if (ntA !== ntB) return ntA - ntB;
                return new Date(a.fechaRef) - new Date(b.fechaRef);
            });

            const primary = cuenta.ordenes[0];
            if (!primary || !primary.ymServicio) continue;

            // Costo total de la cuenta
            let ventaC = 0;
            if (cuenta.esMulti) {
                const maxTotal = Math.max(...cuenta.ordenes.map(o => parseFloat(o.costo_total_tratamiento || 0)));
                const costoPrimera = parseFloat(primary.costo || primary.costo_con_iva || primary.costo_sin_iva || 0);
                const sumaCostos = cuenta.ordenes.reduce((s, o) => s + (parseFloat(o.costo || 0)), 0);
                ventaC = maxTotal > 0 ? maxTotal : (costoPrimera > 0 ? costoPrimera : sumaCostos);
            } else {
                ventaC = parseFloat(primary.costo || primary.costo_total_tratamiento || primary.costo_con_iva || primary.costo_sin_iva || 0);
                if (ventaC === 0 && primary.estatus !== 'Completado' && parseFloat(primary.ingresos_cobrados || 0) > 0) {
                    ventaC = parseFloat(primary.ingresos_cobrados);
                }
            }

            // Pagos asociados a esta cuenta (para multi-tratamiento pueden estar en pagosPorGrupo o pagosPorOrden)
            let pagosCuenta = [];
            if (cuenta.esMulti) {
                pagosCuenta = [...(pagosPorGrupo.get(cuenta.key) || [])];
                cuenta.ordenes.forEach(o => {
                    const extra = pagosPorOrden.get(`O_${o.id_orden}`) || [];
                    pagosCuenta.push(...extra);
                });
            } else {
                pagosCuenta = pagosPorOrden.get(cuenta.key) || [];
            }

            const pagosAntesDeM = pagosCuenta
                .filter(p => p.ym < targetYM)
                .reduce((s, p) => s + p.monto, 0);

            const pagosEnMLista = pagosCuenta.filter(p => p.ym === targetYM);
            const pagosEnM = pagosEnMLista.reduce((s, p) => s + p.monto, 0);
            const pagosHastaFinDeM = pagosAntesDeM + pagosEnM;

            const hayOrdenCompletada = cuenta.ordenes.some(o => o.estatus === 'Completado');

            if (primary.ymServicio === targetYM) {
                // Venta originada en el mes consultado
                const estatusAplicaVenta = incluirProgramados || hayOrdenCompletada;

                if (estatusAplicaVenta) {
                    const pagoAplicado = Math.min(ventaC, pagosHastaFinDeM);
                    const saldoMesC = Math.max(0, ventaC - pagosHastaFinDeM);

                    resumenMap[primary.categoria].venta += ventaC;
                    resumenMap[primary.categoria].pago += pagoAplicado;
                    resumenMap[primary.categoria].saldo += saldoMesC;

                    registrarSaldoCliente(cuenta, saldoMesC, primary);
                }

                pagosEnMLista.forEach(p => registrarCobranzaCliente(p, false));
            } else if (primary.ymServicio < targetYM) {
                // Cuenta de meses anteriores: aporta a SALDO ANT, ABONO y posible saldo pendiente actual
                if (hayOrdenCompletada) {
                    const saldoAntC = Math.max(0, ventaC - pagosAntesDeM);
                    if (saldoAntC > 0.009) {
                        saldoAnterior += saldoAntC;
                        const abonoAplicadoC = Math.min(saldoAntC, pagosEnM);
                        abonoAnterior += abonoAplicadoC;

                        const saldoRestanteC = Math.max(0, saldoAntC - pagosEnM);
                        registrarSaldoCliente(cuenta, saldoRestanteC, primary);
                    }
                }

                pagosEnMLista.forEach(p => registrarCobranzaCliente(p, true));
            } else {
                // Venta futura (> targetYM) con pago recibido anticipadamente dentro de targetYM
                pagosEnMLista.forEach(p => registrarCobranzaCliente(p, false));
            }
        }

        // Construir respuesta limpia y redondeada
        const tablaServicios = CATEGORIAS_SERVICIO.map(cat => {
            const r = resumenMap[cat.key];
            return {
                key: r.key,
                servicio: r.servicio,
                cantidad: r.cantidad,
                venta: redondear2(r.venta),
                pago: redondear2(r.pago),
                saldo: redondear2(r.saldo)
            };
        });

        const totales = tablaServicios.reduce(
            (acc, row) => ({
                cantidad: acc.cantidad + row.cantidad,
                venta: redondear2(acc.venta + row.venta),
                pago: redondear2(acc.pago + row.pago),
                saldo: redondear2(acc.saldo + row.saldo)
            }),
            { cantidad: 0, venta: 0, pago: 0, saldo: 0 }
        );

        const cobranzaEsperada90 = redondear2(totales.venta * 0.9);
        const cobranzaEfectivaPct = totales.venta > 0 ? Math.round((totales.pago / totales.venta) * 100) : 0;

        const saldoAntRed = redondear2(saldoAnterior);
        const abonoRed = redondear2(abonoAnterior);
        const saldoActualRed = redondear2(Math.max(0, saldoAntRed - abonoRed + totales.saldo));

        const listaCobranza = Array.from(cobranzaPorCliente.values())
            .map(c => ({
                id_cliente: c.id_cliente,
                nombre: c.nombre.toUpperCase(),
                pago: redondear2(c.pago),
                abono_anterior: redondear2(c.abono_anterior),
                folios: Array.from(c.folios),
                metodos: Array.from(c.metodos)
            }))
            .sort((a, b) => b.pago - a.pago || a.nombre.localeCompare(b.nombre));

        const listaSaldoActual = Array.from(saldoPorCliente.values())
            .map(s => ({
                id_cliente: s.id_cliente,
                nombre: s.nombre.toUpperCase(),
                saldo: redondear2(s.saldo),
                folios: s.folios,
                ultimo_ym: s.ultimo_ym
            }))
            .sort((a, b) => b.saldo - a.saldo || a.nombre.localeCompare(b.nombre));

        res.json({
            exito: true,
            periodo: {
                anio,
                mes,
                ym: targetYM,
                incluir_programados: incluirProgramados
            },
            anios_disponibles: Array.from(aniosDisponibles).sort((a, b) => b - a),
            tabla_servicios: tablaServicios,
            totales,
            indicadores: {
                cobranza_esperada_90: cobranzaEsperada90,
                cobranza_efectiva_pct: cobranzaEfectivaPct,
                saldo_anterior: saldoAntRed,
                abono: abonoRed,
                saldo_actual: saldoActualRed
            },
            cobranza_lista: listaCobranza,
            total_cobranza_lista: redondear2(listaCobranza.reduce((s, i) => s + i.pago, 0)),
            saldo_actual_lista: listaSaldoActual,
            total_saldo_actual_lista: redondear2(listaSaldoActual.reduce((s, i) => s + i.saldo, 0))
        });
    } catch (error) {
        console.error('Error al generar resumen mensual de dirección:', error);
        res.status(500).json({ exito: false, error: 'Error al calcular el reporte mensual: ' + error.message });
    }
});

module.exports = router;
