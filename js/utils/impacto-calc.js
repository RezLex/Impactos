import { calcularMes, toISODate, anteriorNomina, gastoFijoDisponible } from './ciclo.js';
import { calcularSaldo } from './saldo.js';
import { esTarjetaActiva } from './tarjetas.js';

const r2 = n => Math.round((Number(n) || 0) * 100) / 100;

// ── Private helpers ─────────────────────────────────────────────────────────

function _fechaPagoFromDate(fechaISO, ciclo, festivosMX) {
  if (!ciclo || !fechaISO) return null;
  const d = _d(fechaISO);
  let year = d.getFullYear(), month = d.getMonth();
  let p = calcularMes(ciclo, year, month, festivosMX);
  if (p.fechaCorte < d) {
    const nx = new Date(year, month + 1, 1);
    p = calcularMes(ciclo, nx.getFullYear(), nx.getMonth(), festivosMX);
  }
  return p.fechaPago || null;
}

function _enMes(fechaPago, mes, festivosMX) {
  if (!fechaPago) return false;
  const nom = anteriorNomina(fechaPago, festivosMX);
  return !!nom && toISODate(nom).slice(0, 7) === mes;
}

function _primerCiclo(ciclo, fechaCompra, festivosMX) {
  if (!ciclo || !fechaCompra) return null;
  const d = _d(fechaCompra);
  let year = d.getFullYear(), month = d.getMonth();
  const p = calcularMes(ciclo, year, month, festivosMX);
  if (p.fechaCorte < d) {
    const nx = new Date(year, month + 1, 1);
    return { cicloYear: nx.getFullYear(), cicloMonth: nx.getMonth() };
  }
  return { cicloYear: year, cicloMonth: month };
}

/**
 * Ciclo vigente para una compra de Contado diferida sin resolver: a diferencia
 * de una compra normal (que se ubica una sola vez, para siempre, en el ciclo
 * de su fecha), una diferida con saldo pendiente que nunca se registró se
 * recorre al SIGUIENTE ciclo en cuanto el CORTE del actual ya pasó respecto a
 * `hoy` — no espera hasta la fecha de pago: si al cortar sigue sin nada
 * registrado, se trata como saldo del siguiente periodo, en vez de dejarlo
 * fijo en un mes que ya cerró su corte.
 */
function _cicloVigenteDiferido(ciclo, fechaAncla, festivosMX, hoy) {
  let pc = _primerCiclo(ciclo, fechaAncla, festivosMX);
  if (!pc) return null;
  let p = calcularMes(ciclo, pc.cicloYear, pc.cicloMonth, festivosMX);
  let guard = 0;
  while (p.fechaCorte && toISODate(p.fechaCorte) < hoy && guard++ < 36) {
    const nx = new Date(pc.cicloYear, pc.cicloMonth + 1, 1);
    pc = { cicloYear: nx.getFullYear(), cicloMonth: nx.getMonth() };
    p = calcularMes(ciclo, pc.cicloYear, pc.cicloMonth, festivosMX);
  }
  return p;
}

function _mesInt(mes) {
  const [y, m] = mes.split('-').map(Number);
  return y * 12 + m;
}

const _d = s => s ? new Date(String(s).includes('T') ? s : s + 'T12:00:00') : null;

function _sigHabil(date, festivosMX) {
  const festSet = new Set(festivosMX.map(f => f.fecha));
  const d = new Date(date);
  while (d.getDay() === 0 || d.getDay() === 6 || festSet.has(toISODate(d))) {
    d.setDate(d.getDate() + 1);
  }
  return d;
}

function _calcularFechaGastoMes(gasto, year, month, festivosMX) {
  if (gasto.semanaDelMes && gasto.diaSemana) {
    const jsDay = gasto.diaSemana === 7 ? 0 : gasto.diaSemana;
    if (gasto.semanaDelMes === -1) {
      const d = new Date(year, month + 1, 0);
      while (d.getDay() !== jsDay) d.setDate(d.getDate() - 1);
      return _sigHabil(d, festivosMX);
    }
    let count = 0;
    const d = new Date(year, month, 1);
    while (d.getMonth() === month) {
      if (d.getDay() === jsDay) { count++; if (count === gasto.semanaDelMes) return _sigHabil(new Date(d), festivosMX); }
      d.setDate(d.getDate() + 1);
    }
    return null;
  }
  if (gasto.diasIntervalo && gasto.fechaInicio) {
    const inicio = new Date(gasto.fechaInicio + 'T12:00:00');
    const monthStart = new Date(year, month, 1);
    const monthEnd   = new Date(year, month + 1, 0, 23, 59, 59);
    const n = Math.ceil(Math.ceil((monthStart - inicio) / 86400000) / gasto.diasIntervalo);
    for (let i = Math.max(0, n - 1); i <= n + 2; i++) {
      const d = new Date(inicio); d.setDate(d.getDate() + i * gasto.diasIntervalo);
      if (d >= monthStart && d <= monthEnd) return _sigHabil(d, festivosMX);
    }
    return null;
  }
  if (gasto.diaCobro) {
    const day = parseInt(gasto.diaCobro, 10);
    if (!isNaN(day) && day >= 1 && day <= 31) {
      return new Date(year, month, Math.min(day, new Date(year, month + 1, 0).getDate()));
    }
  }
  return null;
}

// ── Public API ───────────────────────────────────────────────────────────────

/**
 * Finds the billing period whose anteriorNomina(fechaPago) falls in mes.
 * Checks current month and the previous one (some cards pay early next month).
 * Returns { fechaCorte: Date, fechaPago: Date } or null if not found.
 */
export function calcularCicloParaMes(ciclo, mes, festivosMX) {
  if (!ciclo) return null;
  const [y, mo] = mes.split('-').map(Number);
  // Check next month (+1), current (0) and previous (-1) — payment on day 1 maps to next month's ciclo
  for (let delta = -1; delta <= 1; delta++) {
    const d = new Date(y, mo - 1 - delta, 1);
    const p = calcularMes(ciclo, d.getFullYear(), d.getMonth(), festivosMX);
    if (!p.fechaPago) continue;
    const nom = anteriorNomina(p.fechaPago, festivosMX);
    if (nom && toISODate(nom).slice(0, 7) === mes) return p;
  }
  return null;
}

/** Finds the ciclo payment date for a billing period containing fechaISO. */
export function calcularFechaPagoFromDate(fechaISO, ciclo, festivosMX) {
  return _fechaPagoFromDate(fechaISO, ciclo, festivosMX);
}

/** De Contado items for a tarjeta whose anteriorNomina(fechaPago) falls in mes.
 *  Diferido items are excluded once total < 0.005 (fully registered via pagos).
 *  `fechaEfectiva`, si está, ubica el periodo en vez de `fechaCompra` — para
 *  compras que aparecieron en el estado de cuenta en otra fecha distinta a
 *  cuando se compraron (ver UI en msi.js: "Fecha de liquidación").
 *  Una diferida con saldo pendiente sin resolver se recorre al siguiente
 *  ciclo si el de su fecha original ya venció (ver _cicloVigenteDiferido). */
export function getContadoMes(contadoItems, tarjetaId, ciclo, mes, festivosMX, hoy = toISODate(new Date())) {
  return contadoItems.filter(c => {
    if (c.tarjetaId !== tarjetaId) return false;
    if (c.diferido && (Number(c.total) || 0) < 0.005) return false;
    const fechaAncla = c.fechaEfectiva || c.fechaCompra;
    if (c.diferido) {
      const p = _cicloVigenteDiferido(ciclo, fechaAncla, festivosMX, hoy);
      return _enMes(p?.fechaPago, mes, festivosMX);
    }
    return _enMes(_fechaPagoFromDate(fechaAncla, ciclo, festivosMX), mes, festivosMX);
  });
}

/** Pagos diferidos (contado or msi) for a tarjeta whose próximo pago anteriorNomina falls in mes. */
export function getPagosDiferidosMes(pagosDiferidos, tarjetaId, ciclo, mes, festivosMX, diferidoMap) {
  if (!ciclo) return [];
  return pagosDiferidos.filter(p => {
    if (p.tarjetaId !== tarjetaId) return false;
    const compra = diferidoMap[p.compraId];
    if (!compra) return false;

    const pc = _primerCiclo(ciclo, p.fecha, festivosMX);
    if (!pc) return false;

    // Mismo fix que getPlazosMes: recorre las cuotas por fecha en vez de usar
    // `mesesPagados` para ubicar la vigente — ese conteo avanza con el tiempo
    // y un mes ya cerrado deja de encontrar la suya.
    // mesesTotal || 1: contado diferido pagos are single-occurrence; they retire after cerrarMes.
    const mesesTotal = Number(compra.mesesTotal) || 1;
    for (let i = 0; i < mesesTotal; i++) {
      const nx = new Date(pc.cicloYear, pc.cicloMonth + i, 1);
      const pp = calcularMes(ciclo, nx.getFullYear(), nx.getMonth(), festivosMX);
      if (_enMes(pp.fechaPago, mes, festivosMX)) return true;
    }
    return false;
  });
}

/**
 * Calendario de cuotas de una compra a plazos: los `mesesTotal` periodos desde su
 * primer corte, saltando los meses de `mesesSinCobro` ('YYYY-MM' de Impacto): el
 * banco no cobró ahí la mensualidad, así que esa cuota y las siguientes se
 * recorren un periodo.
 * @returns {Array<{mes:string|null, fechaCorte:Date, fechaPago:Date}>}
 */
export function periodosPlazo(ciclo, fechaAncla, mesesTotal, festivosMX, mesesSinCobro = []) {
  const pc    = _primerCiclo(ciclo, fechaAncla, festivosMX);
  const total = Number(mesesTotal) || 0;
  if (!pc) return [];
  const omitidos = new Set(mesesSinCobro);
  const periodos = [];
  for (let i = 0; periodos.length < total && i < total + omitidos.size; i++) {
    const nx  = new Date(pc.cicloYear, pc.cicloMonth + i, 1);
    const p   = calcularMes(ciclo, nx.getFullYear(), nx.getMonth(), festivosMX);
    const nom = p.fechaPago ? anteriorNomina(p.fechaPago, festivosMX) : null;
    const mes = nom ? toISODate(nom).slice(0, 7) : null;
    if (mes && omitidos.has(mes)) continue;
    periodos.push({ mes, fechaCorte: p.fechaCorte, fechaPago: p.fechaPago });
  }
  return periodos;
}

/**
 * Aplica, sin persistir, lo que el usuario indicó sobre las mensualidades de `mes`
 * que el banco no cobró. `elecciones`: `{ [msiId]: 'despues' | 'bonificada' }`.
 *  - 'despues': el mes entra en `mesesSinCobro` y la cuota se recorre.
 *  - 'bonificada': la cuota cuenta como pagada y un saldo a favor por la
 *    mensualidad, fechado un día antes del corte de `mes`, la descuenta del monto a pagar.
 * @returns {{msi: object[], creditos: object[], recorridas: object[], nuevosCreditos: object[]}}
 */
export function aplicarSinCobro(msiItems, creditosTarjeta, elecciones, ciclo, mes, festivosMX) {
  const corte = calcularCicloParaMes(ciclo, mes, festivosMX)?.fechaCorte;
  // El corte es a medianoche: algo fechado ese mismo día ya cae en el periodo siguiente.
  const fechaCredito = corte ? new Date(corte.getFullYear(), corte.getMonth(), corte.getDate() - 1) : null;
  const recorridas = [], nuevosCreditos = [];
  const msi = msiItems.map(m => {
    if (elecciones[m.id] === 'despues') {
      const nueva = { ...m, mesesSinCobro: [...new Set([...(m.mesesSinCobro || []), mes])] };
      recorridas.push(nueva);
      return nueva;
    }
    if (elecciones[m.id] === 'bonificada' && fechaCredito) {
      nuevosCreditos.push({
        tarjetaId: m.tarjetaId, compraId: m.id, compraColeccion: 'msi',
        fecha: toISODate(fechaCredito), monto: Number(m.mensualidad) || 0,
        origen: 'bonificacion', nota: 'Mensualidad que el banco no cobró',
      });
    }
    return m;
  });
  return { msi, creditos: [...creditosTarjeta, ...nuevosCreditos], recorridas, nuevosCreditos };
}

/** A Plazos items for a tarjeta whose próximo pago anteriorNomina falls en mes.
 *  `fechaEfectiva`, si está, ubica el periodo (y de ahí el calendario de
 *  cuotas) en vez de `fechaCompra` — ver nota en getContadoMes. */
export function getPlazosMes(msiItems, tarjetaId, ciclo, mes, festivosMX) {
  if (!ciclo) return [];
  return msiItems.filter(m => {
    if (m.tarjetaId !== tarjetaId || m.liquidado) return false;
    if (m.diferido && (Number(m.total) || 0) < 0.005) return false; // ya todo registrado en pagos

    // Recorre las mesesTotal cuotas buscando cuál cae en `mes`, en vez de asumir
    // que la vigente es la número `mesesPagados`. Esa suposición se rompe apenas
    // se registra un pago: el mismo `mes` que se está cerrando deja de encontrar
    // su cuota porque `mesesPagados` ya avanzó, y un mes ya cerrado nunca vuelve a
    // encontrar la suya. El resultado no debe depender de cuántas ya se pagaron.
    return periodosPlazo(ciclo, m.fechaEfectiva || m.fechaCompra, m.mesesTotal, festivosMX, m.mesesSinCobro)
      .some(p => p.mes === mes);
  });
}

/** Cómo se aplica un saldo a favor (`modo` de cada registro de creditosTarjeta). */
export const CREDITO_POR_CORTE = 'corte'; // default
export const CREDITO_AL_PAGO   = 'pago';

const _modoCredito = c => c?.modo === CREDITO_AL_PAGO ? CREDITO_AL_PAGO : CREDITO_POR_CORTE;

/**
 * Créditos a favor (bonificación, cancelación, conversión MSI) para una tarjeta.
 * Cada registro trae su propio `modo`:
 *  - 'corte' (default): se ubica igual que una compra, por el CORTE. Con fecha
 *    hasta el corte de un ciclo reduce el pago de ese ciclo; uno posterior ya
 *    pertenece al siguiente estado de cuenta. El sobrante no usado se arrastra
 *    (ver `_creditoArrastrado`).
 *  - 'pago': sigue abonando al pago de `mes` mientras ese pago no se haya
 *    hecho: cae en `mes` si su fecha está entre el pago del mes anterior
 *    (exclusivo) y el pago de `mes` (inclusive). Una vez pagado, uno posterior
 *    cae en el siguiente mes. Sin arrastre.
 */
export function getCreditosMes(creditosTarjeta, tarjetaId, ciclo, mes, festivosMX) {
  if (!ciclo) return [];
  const periodo = calcularCicloParaMes(ciclo, mes, festivosMX);
  const [y, mo]  = mes.split('-').map(Number);
  const prevMes  = `${mo === 1 ? y - 1 : y}-${String(mo === 1 ? 12 : mo - 1).padStart(2, '0')}`;
  const prevPago = calcularCicloParaMes(ciclo, prevMes, festivosMX)?.fechaPago || null;

  return creditosTarjeta.filter(c => {
    if (c.tarjetaId !== tarjetaId || !c.fecha) return false;
    if (_modoCredito(c) === CREDITO_AL_PAGO) {
      if (!periodo?.fechaPago) return false;
      const d = _d(c.fecha);
      if (!d) return false;
      if (prevPago && d <= prevPago) return false;
      return d <= periodo.fechaPago;
    }
    return _enMes(_fechaPagoFromDate(c.fecha, ciclo, festivosMX), mes, festivosMX);
  });
}

/** Confirmed credit gastos for a tarjeta whose anteriorNomina(fechaPago ciclo) falls in mes. */
export function getGastosCreditoMes(gastosItems, tarjetaId, ciclo, mes, festivosMX) {
  return gastosItems.filter(g => {
    if (g.tarjetaId !== tarjetaId || g.estado !== 'registrado') return false;
    return _enMes(_fechaPagoFromDate(g.fechaPago, ciclo, festivosMX), mes, festivosMX);
  });
}

/** Registered debit gastos for mes (filtered by fechaPago directly). */
export function getGastosDebitoMes(gastosItems, mes, debitoIds = null) {
  return gastosItems.filter(g => {
    if (g.estado !== 'registrado') return false;
    if ((g.fechaPago || '').slice(0, 7) !== mes) return false;
    if (debitoIds && !debitoIds.has(g.tarjetaId)) return false;
    return true;
  });
}

/**
 * Returns all debit items for a month:
 * - Gastos fijos with debit card (sin_registro | pendiente | registrado), excluding descartado
 * - Manual debit gastos (registrado, no gastaFijoId)
 */
export function getGastosDebitoCompleto(gastosItems, gastosFijosItems, mes, debitoIds, tarjetas, festivosMX) {
  const [y, mo] = mes.split('-').map(Number);
  const month = mo - 1; // 0-indexed

  // Map gastaFijoId → gastos record for this month
  const fichaMap = new Map(
    gastosItems
      .filter(g => g.gastaFijoId && g.mes === mes && g.estado !== 'descartado')
      .map(g => [g.gastaFijoId, g])
  );

  const result = [];

  // 1. Gastos fijos con tarjeta débito para este mes
  gastosFijosItems.forEach(gasto => {
    const card = tarjetas.find(t => t.id === gasto.tarjetaId);
    if (!card || card.tipo !== 'debito') return;
    const fecha = _calcularFechaGastoMes(gasto, y, month, festivosMX);
    if (!fecha) return;
    const fechaISO = toISODate(fecha);
    if (!fechaISO.startsWith(mes)) return;

    // Check if descartado
    const existing = gastosItems.find(g => g.gastaFijoId === gasto.id && g.mes === mes);
    if (existing?.estado === 'descartado') return;

    const estado = existing?.estado || 'sin_registro';
    result.push({
      gastaFijoId: gasto.id,
      nombre:    gasto.nombre,
      tarjetaId: gasto.tarjetaId,
      formaPago: gasto.formaPago,
      fechaPago: estado === 'registrado' ? existing.fechaPago : fechaISO,
      importe:   estado === 'registrado' ? (Number(existing.importe) || 0) : (Number(gasto.importe) || 0),
      estado,
    });
  });

  // 2. Manuales registrados (sin gastaFijoId)
  gastosItems
    .filter(g =>
      g.estado === 'registrado' &&
      (g.fechaPago || '').slice(0, 7) === mes &&
      debitoIds.has(g.tarjetaId) &&
      !g.gastaFijoId
    )
    .forEach(g => result.push({ ...g, estado: 'registrado' }));

  return result.sort((a, b) => (a.fechaPago || '').localeCompare(b.fechaPago || ''));
}

/**
 * Gastos fijos del mes que TODAVÍA NO se aplican (ni registrado ni
 * descartado) — cualquier forma de pago. Cada uno trae `estatus`:
 * `'pendiente'` (antes de su fecha/quincena disponible, sin doc todavía) o
 * `'porConfirmar'` (ya disponible; si ya existe el doc `pendiente` en
 * Firestore, se reusa su fecha/importe editados; si no, se calculan).
 * `id: null` cuando todavía no hay doc — quien confirme debe crear en vez
 * de actualizar.
 */
export function getGastosFijosPendientes(gastosFijosItems, gastosItems, mes, festivosMX, hoy = toISODate(new Date())) {
  const [y, mo] = mes.split('-').map(Number);
  const month = mo - 1;
  const existentes = new Map(
    gastosItems.filter(g => g.gastaFijoId && g.mes === mes).map(g => [g.gastaFijoId, g])
  );
  const result = [];
  gastosFijosItems.forEach(gasto => {
    const existente = existentes.get(gasto.id);
    if (existente) {
      if (existente.estado === 'pendiente') {
        result.push({ id: existente.id, gastaFijoId: gasto.id, mes, nombre: gasto.nombre,
          tarjetaId: gasto.tarjetaId || '', numeroTarjeta: gasto.numeroTarjeta || '',
          formaPago: gasto.formaPago || '', fechaPago: existente.fechaPago,
          importe: Number(existente.importe) || 0, estatus: 'porConfirmar' });
      }
      return; // registrado/descartado ya se aplicaron o se saltaron — no entran aquí
    }
    const fecha = _calcularFechaGastoMes(gasto, y, month, festivosMX);
    if (!fecha) return;
    const fechaISO = toISODate(fecha);
    if (!fechaISO.startsWith(mes)) return;
    const disponible = gastoFijoDisponible(gasto.formaPago, fecha, hoy, festivosMX);
    result.push({ id: null, gastaFijoId: gasto.id, mes, nombre: gasto.nombre,
      tarjetaId: gasto.tarjetaId || '', numeroTarjeta: gasto.numeroTarjeta || '',
      formaPago: gasto.formaPago || '', fechaPago: fechaISO,
      importe: Number(gasto.importe) || 0, estatus: disponible ? 'porConfirmar' : 'pendiente' });
  });
  return result.sort((a, b) => (a.fechaPago || '').localeCompare(b.fechaPago || ''));
}

/**
 * Saldo a favor de meses ANTERIORES que no alcanzó a usarse y el banco aplica a
 * los siguientes cargos (no lo devuelve). Se arrastra mes a mes desde el primer
 * crédito: lo que sobra de un ciclo —crédito + arrastre − cargos— pasa al
 * siguiente. Los cargos de cada mes salen del mismo cálculo, sin créditos.
 */
function _creditoArrastrado(tarjeta, contadoItems, msiItems, gastosItems, festivosMX, mes, pagosDiferidos, creditosTarjeta) {
  const ciclo = tarjeta.ciclo || null;
  if (!ciclo) return 0;
  // Solo los créditos "por corte" arrastran; los "al pago" ya se consumen dentro de su mes.
  const arrastrables = creditosTarjeta.filter(c => _modoCredito(c) === CREDITO_POR_CORTE);
  const alPago       = creditosTarjeta.filter(c => _modoCredito(c) === CREDITO_AL_PAGO);
  const mesDe = c => {
    const nom = anteriorNomina(_fechaPagoFromDate(c.fecha, ciclo, festivosMX) || new Date(NaN), festivosMX);
    return nom && !isNaN(nom) ? toISODate(nom).slice(0, 7) : null;
  };
  const primero = arrastrables
    .filter(c => c.tarjetaId === tarjeta.id && c.fecha)
    .map(mesDe).filter(Boolean).sort()[0];
  if (!primero || primero >= mes) return 0;

  let carry = 0, m = primero, guard = 0;
  while (m < mes && guard++ < 60) {
    const cargos = calcularEstimadoTarjeta(tarjeta, contadoItems, msiItems, gastosItems, festivosMX, m, pagosDiferidos, alPago, true).estimadoTotal;
    const creditos = getCreditosMes(arrastrables, tarjeta.id, ciclo, m, festivosMX)
      .reduce((t, c) => t + (Number(c.monto) || 0), 0);
    carry = Math.max(0, r2(carry + creditos - cargos));
    const [y, mo] = m.split('-').map(Number);
    m = `${mo === 12 ? y + 1 : y}-${String(mo === 12 ? 1 : mo + 1).padStart(2, '0')}`;
  }
  return carry;
}

/** Calculates estimated amounts for one credit/loan card in a given month. */
export function calcularEstimadoTarjeta(tarjeta, contadoItems, msiItems, gastosItems, festivosMX, mes, pagosDiferidos = [], creditosTarjeta = [], _sinArrastre = false) {
  const ciclo = tarjeta.ciclo || null;
  const tid   = tarjeta.id;

  // Unified map covers both MSI and contado diferido parents.
  const diferidoMap = {};
  msiItems.forEach(m => { if (m.diferido) diferidoMap[m.id] = m; });
  contadoItems.forEach(c => { if (c.diferido) diferidoMap[c.id] = c; });

  const pagosDifMes = getPagosDiferidosMes(pagosDiferidos, tid, ciclo, mes, festivosMX, diferidoMap);

  // Pre-compute total registered monto per compraId across ALL pagos (guards against stale c.total).
  const pagosMontoMap = {};
  pagosDiferidos.forEach(p => {
    pagosMontoMap[p.compraId] = (pagosMontoMap[p.compraId] || 0) + (Number(p.monto) || 0);
  });

  // estimadoContado: non-diferido at full total; diferido at trueRemaining (totalDiferido − pagos).
  // pendienteContado: the diferido portion only — used in the tooltip.
  let estimadoContado  = 0;
  let pendienteContado = 0;
  getContadoMes(contadoItems, tid, ciclo, mes, festivosMX).forEach(c => {
    if (!c.diferido) { estimadoContado += Number(c.total) || 0; return; }
    const totalOrig     = Number(c.totalDiferido || c.total) || 0;
    const trueRemaining = Math.max(0, totalOrig - (pagosMontoMap[c.id] || 0));
    estimadoContado  += trueRemaining;
    pendienteContado += trueRemaining;
  });

  // estimadoPlazos: non-diferido at mensualidad; diferido at total/mesesTotal (m.total decrements with pagos).
  // pendientePlazos: the diferido monthly portion only — used in the tooltip.
  let estimadoPlazos  = 0;
  let pendientePlazos = 0;
  getPlazosMes(msiItems, tid, ciclo, mes, festivosMX).forEach(m => {
    if (!m.diferido) { estimadoPlazos += Number(m.mensualidad) || 0; return; }
    const portion = r2(Number(m.total) / Math.max(1, Number(m.mesesTotal)));
    estimadoPlazos  += portion;
    pendientePlazos += portion;
  });

  const estimadoGastos = getGastosCreditoMes(gastosItems, tid, ciclo, mes, festivosMX)
    .reduce((s, g) => s + (Number(g.importe) || 0), 0);

  let pagosDifContado = 0;
  let pagosDifPlazos  = 0;
  pagosDifMes.forEach(p => {
    const compra = diferidoMap[p.compraId];
    // Contado: single payment, always use p.monto (mesesTotal absent → NaN → falsy).
    // MSI: mensualidad chain → compra.mensualidad → p.monto fallback.
    const men = Number(compra?.mesesTotal)
      ? (p.mensualidad != null ? Number(p.mensualidad)
        : compra?.mensualidad != null ? Number(compra.mensualidad)
        : Number(p.monto))
      : Number(p.monto);
    if (Number(compra?.mesesTotal)) pagosDifPlazos  += men || 0;
    else                             pagosDifContado += men || 0;
  });

  const creditosMes = getCreditosMes(creditosTarjeta, tid, ciclo, mes, festivosMX)
    .reduce((s, c) => s + (Number(c.monto) || 0), 0);
  const creditoArrastrado = _sinArrastre ? 0
    : _creditoArrastrado(tarjeta, contadoItems, msiItems, gastosItems, festivosMX, mes, pagosDiferidos, creditosTarjeta);
  const creditosAplicados = r2(creditosMes + creditoArrastrado);

  return {
    estimadoContado, estimadoPlazos, estimadoGastos,
    pendienteContado, pendientePlazos,
    pagosDifContado, pagosDifPlazos,
    creditosAplicados, creditoArrastrado,
    // Piso en 0: si el saldo a favor del mes supera lo cobrado ese ciclo, no
    // hay "monto a pagar" negativo que registrar — el excedente ya está
    // reflejado en el disponible de la tarjeta (saldo.js), que es quien de
    // verdad arrastra el crédito hacia adelante.
    estimadoTotal: r2(Math.max(0, estimadoContado + estimadoPlazos + estimadoGastos + pagosDifContado + pagosDifPlazos - creditosAplicados)),
  };
}

/**
 * Tarjetas de crédito/préstamo que cuentan en `mes`: todas las activas, y las dadas
 * de baja solo mientras tengan cargos ese mes (mensualidades pendientes, por ejemplo):
 * ese dinero se sigue debiendo. Sin cargos desaparecen, para no dejar filas en $0 que
 * bloqueen el cierre del mes ni sumar su límite al crédito total.
 */
export function tarjetasCreditoDelMes(tarjetas, contadoItems, msiItems, gastosItems, festivosMX, mes, pagosDiferidos = [], creditosTarjeta = []) {
  return tarjetas.filter(t => (t.tipo === 'credito' || t.tipo === 'prestamo') && (esTarjetaActiva(t)
    || calcularEstimadoTarjeta(t, contadoItems, msiItems, gastosItems, festivosMX, mes, pagosDiferidos, creditosTarjeta).estimadoTotal > 0));
}

/** Calculates credit summary totals from an impacto's tarjetas[] array. */
export function calcularTotalesCredito(tarjetasImpacto) {
  let creditoTotal = 0, creditoDisponible = 0;
  tarjetasImpacto.forEach(t => {
    creditoTotal      += Number(t.limiteTotalConf  ?? t.limiteTotal     ?? 0);
    creditoDisponible += Number(t.saldoDispConf    ?? t.saldoDisponible ?? 0);
  });
  return {
    creditoTotal,
    creditoDisponible,
    deudaTotal: r2(Math.max(0, creditoTotal - creditoDisponible)),
  };
}

/**
 * Calculates live totals for an active impacto given current gastos débito.
 * Does NOT mutate the impacto object.
 */
export function recalcTotalesImpacto(impacto, gastosDebitoLive, nominaOverride = null, saldoVivoMap = null, limiteVivoMap = null) {
  const pagoCredito     = impacto.tarjetas.reduce((s, t) => s + (t.pagado ? (Number(t.montoAPagar) || 0) : 0), 0);
  const gastoDebito     = gastosDebitoLive.reduce((s, g) => s + (Number(g.importe) || 0), 0);
  const estimadoCredito = impacto.tarjetas.reduce((s, t) =>
    s + (t.montoAPagar != null ? Number(t.montoAPagar) : (Number(t.estimadoTotal) || 0)), 0);
  const nomRef          = nominaOverride ?? Number(impacto.nominaRef) ?? 0;

  let creditoTotal = 0, creditoDisponible = 0;
  impacto.tarjetas.forEach(t => {
    if (limiteVivoMap && limiteVivoMap[t.tarjetaId] != null) {
      creditoTotal += limiteVivoMap[t.tarjetaId];
    } else {
      creditoTotal += Number(t.limiteTotalConf ?? t.limiteTotal ?? 0);
    }
    if (saldoVivoMap && saldoVivoMap[t.tarjetaId] != null) {
      creditoDisponible += saldoVivoMap[t.tarjetaId];
    } else if (t.saldoDispConf != null) {
      creditoDisponible += Number(t.saldoDispConf);
    } else {
      creditoDisponible += Number(t.saldoDisponible ?? 0);
    }
  });

  return {
    estimadoCredito, pagoCredito, gastoDebito,
    restanteEsperado: r2(nomRef - estimadoCredito - gastoDebito),
    restante:         r2((Number(impacto.presupuesto) || 0) - pagoCredito - gastoDebito),
    creditoTotal,
    creditoDisponible,
    deudaTotal: r2(Math.max(0, creditoTotal - creditoDisponible)),
  };
}

/**
 * Projects estimated impacto data for a future month.
 * Simulates progressive monthly payment of A Plazos.
 */
export function proyectarMes(mes, currentMes, msiItems, contadoItems, gastosItems, tarjetasCredito, nominaAprox, festivosMX, gastosFijosItems = [], todasTarjetas = [], pagosDiferidos = [], creditosTarjeta = []) {
  const targetInt = _mesInt(mes);

  // Simulate msiItems with projected mesesPagados
  const msiProjected = msiItems.map(m => {
    const tarjeta = tarjetasCredito.find(t => t.id === m.tarjetaId);
    const ciclo   = tarjeta?.ciclo;
    if (!ciclo || m.liquidado) return m;
    const mesesPag = Number(m.mesesPagados) || 0;
    const mesesTot = Number(m.mesesTotal)   || 0;
    if (mesesPag >= mesesTot) return m;
    const pc = _primerCiclo(ciclo, m.fechaEfectiva || m.fechaCompra, festivosMX);
    if (!pc) return m;
    const nx  = new Date(pc.cicloYear, pc.cicloMonth + mesesPag, 1);
    const pp  = calcularMes(ciclo, nx.getFullYear(), nx.getMonth(), festivosMX);
    if (!pp.fechaPago) return m;
    const nom = anteriorNomina(pp.fechaPago, festivosMX);
    if (!nom) return m;
    const proximoInt = _mesInt(toISODate(nom).slice(0, 7));
    if (targetInt <= proximoInt) return m;
    return { ...m, mesesPagados: Math.min(mesesPag + (targetInt - proximoInt), mesesTot) };
  });

  const [py, pmo] = mes.split('-').map(Number);
  const debitoIds = new Set(todasTarjetas.filter(t => t.tipo === 'debito').map(t => t.id));

  const tarjetas = tarjetasCredito.map(t => {
    const est = calcularEstimadoTarjeta(t, contadoItems, msiProjected, gastosItems, festivosMX, mes, pagosDiferidos, creditosTarjeta);

    // Gastos fijos de crédito: incluir si el card tiene pago en este mes (vía nómina anterior)
    // y el gasto fijo ocurre en el mes calendario objetivo
    let estimadoGastosFijos = 0;
    if (gastosFijosItems.length && t.ciclo) {
      const periodo = calcularCicloParaMes(t.ciclo, mes, festivosMX);
      if (periodo?.fechaPago) {
        // El ciclo de pago de este mes cubre cargos hasta la fecha de corte.
        // Un gasto confirmado en el mes del corte (mesCorte) o en el mes proyectado
        // ya está capturado por getGastosCreditoMes — no duplicar en estimadoGastosFijos.
        const mesCorte = periodo.fechaCorte ? toISODate(periodo.fechaCorte).slice(0, 7) : mes;
        gastosFijosItems.forEach(gf => {
          if (gf.tarjetaId !== t.id) return;
          const yaRegistrado = gastosItems.some(g =>
            g.gastaFijoId === gf.id &&
            g.estado === 'registrado' &&
            (g.mes === mes || g.mes === mesCorte)
          );
          if (yaRegistrado) return;
          const fecha = _calcularFechaGastoMes(gf, py, pmo - 1, festivosMX);
          if (fecha && toISODate(fecha).startsWith(mes))
            estimadoGastosFijos += Number(gf.importe) || 0;
        });
      }
    }
    let fechaCorte = null, fechaPago = null;
    if (t.ciclo) {
      const p = calcularCicloParaMes(t.ciclo, mes, festivosMX);
      fechaCorte = p?.fechaCorte ? toISODate(p.fechaCorte) : null;
      fechaPago  = p?.fechaPago  ? toISODate(p.fechaPago)  : null;
    }
    const estimadoGastos = r2(est.estimadoGastos + estimadoGastosFijos);
    // Disponible en vivo (incluye compras/pagos/créditos posteriores a la
    // última actualización) — no el snapshot crudo, para que "Crédito total /
    // Disponible" en la proyección sí refleje el saldo a favor registrado.
    const liveSaldo = calcularSaldo(t, contadoItems, msiItems, gastosItems, pagosDiferidos, creditosTarjeta);
    return {
      tarjetaId: t.id, nombre: t.nombre, institucion: '', color: '#607d8b',
      limiteTotal: Number(t.limiteTotal) || 0, saldoDisponible: liveSaldo ? liveSaldo.disponible : (t.saldoDisponible ?? null),
      fechaCorte, fechaPago,
      ...est,
      estimadoGastos,
      estimadoTotal: r2(Math.max(0, est.estimadoContado + est.estimadoPlazos + estimadoGastos + (est.pagosDifContado || 0) + (est.pagosDifPlazos || 0) - (est.creditosAplicados || 0))),
      confirmado: false, pagado: false,
    };
  });

  const gastosDeb   = gastosFijosItems.length
    ? getGastosDebitoCompleto(gastosItems, gastosFijosItems, mes, debitoIds, todasTarjetas, festivosMX)
    : getGastosDebitoMes(gastosItems, mes);
  const gastoDebito = r2(gastosDeb.reduce((s, g) => s + (Number(g.importe) || 0), 0));
  const estCredito  = r2(tarjetas.reduce((s, t) => s + t.estimadoTotal, 0));

  return {
    mes, estado: 'proyeccion', presupuesto: nominaAprox, nominaRef: nominaAprox,
    tarjetas, gastosDebito: gastosDeb,
    totales: {
      estimadoCredito: estCredito, pagoCredito: 0, gastoDebito,
      restanteEsperado: r2(nominaAprox - estCredito - gastoDebito),
      restante:         r2(nominaAprox - estCredito - gastoDebito),
      ...calcularTotalesCredito(tarjetas),
    },
  };
}
