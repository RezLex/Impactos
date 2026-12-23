import { getAll, create, update, upsert, remove, batchUpdate, recentWhere } from '../utils/db.js';
import { prefillDesdeDatos } from '../utils/prefill-compra.js';

const _hasRealTime = dt => dt?.length > 10 && !dt.includes('T12:00:00');

const _wireTimeToggle = () => {
  const todayStr = () => {
    const n = new Date();
    return `${n.getFullYear()}-${String(n.getMonth()+1).padStart(2,'0')}-${String(n.getDate()).padStart(2,'0')}`;
  };
  const nowTime = () => {
    const n = new Date();
    return `${String(n.getHours()).padStart(2,'0')}:${String(n.getMinutes()).padStart(2,'0')}`;
  };
  document.querySelectorAll('[data-toggle-time]').forEach(btn => {
    const input      = document.querySelector(`[name="${btn.dataset.toggleTime}"]`);
    if (!input) return;
    const wrapper    = input.closest('.time-toggle-wrapper') || input;
    const dateInput  = document.querySelector(`[name="${btn.dataset.toggleTime.replace(/Time$/, '')}"]`);

    // Si el campo ya trae hora (editar una compra con hora real), hay que
    // mostrarlo: si no, el dato existe y se guardaría, pero el usuario no lo ve.
    if (input.value) {
      wrapper.style.display = '';
      btn.querySelector('i').style.color = 'var(--bs-primary)';
    }

    btn.addEventListener('click', () => {
      const visible = wrapper.style.display !== 'none';
      wrapper.style.display = visible ? 'none' : '';
      btn.querySelector('i').style.color = visible ? '' : 'var(--bs-primary)';
      if (visible) {
        input.value = '';
      } else if (!input.value && dateInput?.value === todayStr()) {
        input.value = nowTime();
      }
    });
  });
};

const _wireTimePicker = () => {
  document.querySelectorAll('input[type=time]').forEach(el => {
    el.addEventListener('click', () => { try { el.showPicker(); } catch(e) {} });
    el.addEventListener('keydown', e => e.preventDefault());
  });
};

const _applyTime = (dateStr, timeStr) => {
  if (!dateStr || dateStr.length !== 10) return dateStr;
  if (timeStr) return `${dateStr}T${timeStr}:00`;
  return _addTime(dateStr);
};


const _addTime = s => {
  if (!s || s.length !== 10) return s;
  const n = new Date();
  const today = `${n.getFullYear()}-${String(n.getMonth()+1).padStart(2,'0')}-${String(n.getDate()).padStart(2,'0')}`;
  return s === today
    ? `${s}T${String(n.getHours()).padStart(2,'0')}:${String(n.getMinutes()).padStart(2,'0')}:${String(n.getSeconds()).padStart(2,'0')}`
    : `${s}T12:00:00`;
};
import { currency, fmtDate, r2, fmtMonth } from '../utils/formatters.js';
import { toast, confirmDelete, openModal, closeModal } from '../utils/ui.js';
import { calcularMes, toISODate, anteriorNomina, gastoFijoDisponible } from '../utils/ciclo.js';
import { getGastosFijosPendientes, getContadoMes, getPlazosMes, getPagosDiferidosMes, calcularCicloParaMes, periodosPlazo } from '../utils/impacto-calc.js';
import { limitarDisponible } from '../utils/saldo.js';
import { tarjetasSeleccionables, numerosSeleccionables, numeroPorDefecto } from '../utils/tarjetas.js';
import { calcularDistribucion } from '../utils/bonificaciones.js';
import { bonifFieldsHTML, wireBonifFields, saveBonif } from '../utils/bonif-form.js';

const FORMA_PAGO = { automatico: 'Automático', retiro: 'Retiro', transferencia: 'Transferencia' };
const ORIGEN_CREDITO_LABEL = {
  bonificacion:  'Bonificación',
  cancelacion:   'Cancelación de compra',
  conversionMsi: 'Conversión a MSI',
  excedente:     'Excedente sobre el límite',
  otro:          'Otro',
};

// Estatus de un gasto fijo del mes — 'pendiente'/'porConfirmar' son calculados
// (getGastosFijosPendientes), no necesariamente un `estado` guardado en
// Firestore; 'aplicado' es el `estado: 'registrado'` de siempre.
const ESTATUS_GASTO_LABEL = { pendiente: 'Pendiente', porConfirmar: 'Por confirmar', aplicado: 'Aplicado' };
const ESTATUS_GASTO_CLS   = {
  pendiente:    'bg-secondary-subtle text-secondary',
  porConfirmar: 'bg-warning-subtle text-warning-emphasis',
  aplicado:     'bg-success-subtle text-success',
};

// Filtros y orden de la pestaña Todas. Viven en el módulo (no dentro de
// `renderView`) para sobrevivir a los `renderView` que disparan los modales al
// guardar; se reinician al entrar a la ruta y con "Limpiar filtros".
let busquedaActual;
let filtroTodasMes;
let filtroTodasTipo;
let filtroTodasSinMes;
let filtroTodasTipoReg;        // '' | 'contado' | 'plazos' | 'gastos' | 'diferidos' (contado o plazos) | 'bonificacion'
let filtroTodasInst;           // '' | institucionId | '__sin_inst__'
let filtroTodasSoloPendDif;    // con tipo "Diferidos": solo las que tienen saldo sin registrar en pagos
let filtroTodasSoloBonifPend;  // con tipo "Con Bonificación": solo las que no tienen la aplicación confirmada
let ordenTodas;                // { campo: 'fecha'|'pago', dir: 'asc'|'desc' } elegido en los encabezados; null = orden por defecto

function _resetFiltrosTodas() {
  busquedaActual           = '';
  filtroTodasMes           = toISODate(new Date()).slice(0, 7);
  filtroTodasTipo          = 'compra';
  filtroTodasSinMes        = true;
  filtroTodasTipoReg       = '';
  filtroTodasInst          = '';
  filtroTodasSoloPendDif   = false;
  filtroTodasSoloBonifPend = false;
  ordenTodas               = null;
}
_resetFiltrosTodas();

/** ¿Algún filtro de Todas distinto del valor por defecto? (habilita "Limpiar filtros"). */
function _hayFiltrosTodas() {
  return !!(busquedaActual.trim() || filtroTodasTipoReg || filtroTodasInst || !filtroTodasSinMes
    || filtroTodasTipo !== 'compra' || ordenTodas
    || filtroTodasMes !== toISODate(new Date()).slice(0, 7));
}

export async function render(container, tab = null, query = null) {
  _resetFiltrosTodas();
  // La presencia de `meses` es lo que distingue una compra a plazos: los
  // parámetros que no aplican se omiten del enlace, no llegan vacíos.
  const tipoQuery = query?.has('meses') ? 'plazos' : null;
  await renderView(container, tab || tipoQuery || 'todas', query);
}

async function renderView(container, initialTab = 'todas', query = null) {
  try {
    const [contadoItems, msiItems, instituciones, tarjetas, festivosMX, gastosItems, gastosFijosItems, pagosDiferidos, creditosTarjeta, bonificaciones] = await Promise.all([
      getAll('contado'),
      getAll('msi'),
      getAll('instituciones'),
      getAll('tarjetas'),
      getAll('festivosMX'),
      getAll('gastos', recentWhere('mes')),
      getAll('gastosFijos'),
      getAll('pagosDiferidos'),
      getAll('creditosTarjeta'),
      getAll('bonificaciones'),
    ]);

    if (query && (query.get('desc') || query.get('total'))) {
      // Limpiar el query string de la barra de direcciones: no dispara hashchange,
      // así que un refresh o "atrás" no vuelve a abrir el modal con datos viejos.
      const cleanHash = location.hash.split('?')[0];
      history.replaceState(null, '', location.pathname + location.search + cleanHash);

      const pre = _prefillDesdeQuery(query, tarjetas, contadoItems, msiItems);
      if (pre === 'duplicado') {
        toast('Esta compra ya fue registrada (mismo enlace usado antes)', 'info');
      } else if (pre) {
        // Se usa el modal del Registro Rápido, no el de esta vista: trae la
        // vista previa (ciclo, disponible e impacto del mes), que es
        // justamente lo que se quiere revisar antes de aceptar un pre-registro.
        const { openQuickAdd } = await import('./quick-add.js');
        const esMsi = pre.tipo === 'msi';
        openQuickAdd(esMsi ? 'plazos' : 'contado', pre.datos,
          () => renderView(container, esMsi ? 'plazos' : 'contado'));
      }
    }

    // Index pagosDiferidos by compraId for fast lookup
    const pagosMap = {};
    pagosDiferidos.forEach(p => {
      if (!pagosMap[p.compraId]) pagosMap[p.compraId] = [];
      pagosMap[p.compraId].push(p);
    });

    // Index creditosTarjeta by compraId for fast lookup (créditos sin compraId no aparecen aquí)
    const creditosMap = {};
    creditosTarjeta.forEach(cr => {
      if (!cr.compraId) return;
      if (!creditosMap[cr.compraId]) creditosMap[cr.compraId] = [];
      creditosMap[cr.compraId].push(cr);
    });
    const _rebuildCreditosMap = () => {
      Object.keys(creditosMap).forEach(k => delete creditosMap[k]);
      creditosTarjeta.forEach(cr => {
        if (!cr.compraId) return;
        if (!creditosMap[cr.compraId]) creditosMap[cr.compraId] = [];
        creditosMap[cr.compraId].push(cr);
      });
    };

    // State: which diferido compras are expanded
    const expandedDiferidos = new Set();

    const _rebuildPagosMap = () => {
      Object.keys(pagosMap).forEach(k => delete pagosMap[k]);
      pagosDiferidos.forEach(p => {
        if (!pagosMap[p.compraId]) pagosMap[p.compraId] = [];
        pagosMap[p.compraId].push(p);
      });
    };

    // ── Acciones de pagos diferidos (compartidas por De Contado, A Plazos y Todas/buscador) ──

    /** Borra un pago diferido y recalcula el pendiente (`total`) de su compra en `coleccion`. */
    const _eliminarPagoDiferido = async (pagoId, compra, coleccion) => {
      await remove('pagosDiferidos', pagoId);
      const idx = pagosDiferidos.findIndex(x => x.id === pagoId);
      if (idx >= 0) pagosDiferidos.splice(idx, 1);
      if (compra) {
        compra.total = _recalcTotalDiferido(compra, pagosDiferidos);
        await update(coleccion, compra.id, { total: compra.total });
      }
      toast('Pago eliminado');
    };

    /** Registra una cuota de un pago diferido de una compra a plazos y recalcula el restante de la compra. */
    const _pagarCuotaDiferido = async (pago, compra) => {
      const mens     = Number(pago.mensualidad != null ? pago.mensualidad : compra.mensualidad) || 0;
      const rest     = pago.restante != null ? Number(pago.restante) : Math.max(0, Number(pago.monto) - mens * (Number(pago.mesesPagados) || 0));
      const newMeses = (Number(pago.mesesPagados) || 0) + 1;
      const newRest  = r2(Math.max(0, rest - mens));
      pago.mesesPagados = newMeses;
      pago.restante     = newRest;
      await update('pagosDiferidos', pago.id, { mesesPagados: newMeses, restante: newRest });
      // Recalcular restante del padre
      const pagosDeLaCompra = pagosDiferidos.filter(p => p.compraId === compra.id);
      const sumRest = pagosDeLaCompra.reduce((s, p) => {
        const m2 = Number(p.mensualidad != null ? p.mensualidad : compra.mensualidad) || 0;
        return s + (p.restante != null ? Number(p.restante) : Math.max(0, Number(p.monto) - m2 * (Number(p.mesesPagados) || 0)));
      }, 0);
      const nuevoRestante = r2(sumRest + (Number(compra.total) || 0));
      compra.restante = nuevoRestante;
      await update('msi', compra.id, { restante: nuevoRestante });
    };

    /**
     * Recarga la vista (vuelve a leer de Firestore) tras guardar desde un modal y
     * regresa al mismo scroll. Los filtros de Todas viven en el módulo, así que
     * también se conservan.
     */
    const _recargarConScroll = async tab => {
      const y = window.scrollY;
      await renderView(container, tab);
      window.scrollTo(0, y);
    };

    const _rerenderAcordeon = (acordeonId, renderFn) => {
      const abiertos = [...document.querySelectorAll(`#${acordeonId} .accordion-collapse.show`)].map(el => el.id);
      const scrollY = window.scrollY;
      _rebuildPagosMap();
      renderFn();
      // Restore open panels without animation, then restore scroll
      abiertos.forEach(id => {
        const el = document.getElementById(id);
        if (el && !el.classList.contains('show')) {
          el.style.transition = 'none';
          el.classList.add('show');
          const btn = document.querySelector(`[data-bs-target="#${id}"]`);
          if (btn) btn.classList.remove('collapsed');
          requestAnimationFrame(() => { el.style.transition = ''; });
        }
      });
      window.scrollTo(0, scrollY);
    };

    const _buildPagoCellHtml = (tc, fechaISO) => {
      if (!tc?.ciclo || !fechaISO) return '—';
      const dt = new Date(String(fechaISO).includes('T') ? fechaISO : fechaISO + 'T12:00:00');
      let year = dt.getFullYear(), month = dt.getMonth();
      let p = calcularMes(tc.ciclo, year, month, festivosMX);
      if (p.fechaCorte < dt) {
        const next = new Date(year, month + 1, 1);
        p = calcularMes(tc.ciclo, next.getFullYear(), next.getMonth(), festivosMX);
      }
      return _pagoCellDePeriodo(p);
    };

    /** Nómina (anterior al pago) + fecha límite de pago de un periodo `{ fechaPago }` ya calculado. */
    const _pagoCellDePeriodo = p => {
      if (!p?.fechaPago) return '—';
      const lim = fmtDate(toISODate(p.fechaPago));
      const nom = anteriorNomina(p.fechaPago, festivosMX);
      return `${nom ? `<span style="color:var(--bs-primary);font-weight:600"><i class="bi bi-wallet2 me-1"></i>${fmtDate(toISODate(nom))}</span><br>` : ''}<small class="text-muted"><i class="bi bi-credit-card me-1" style="font-size:0.7rem"></i>${lim}</small>`;
    };

    const instMap = Object.fromEntries(instituciones.map(i => [i.id, i]));
    const cardMap = Object.fromEntries(tarjetas.map(t => [t.id, { ...t, inst: instMap[t.institucionId] }]));

    // Bonificación repartida a cada compra ligada (módulo Bonificaciones), para
    // que `_bonifTotal` la pinte igual que una bonificación manual.
    _bonifLigadas = new Map();
    {
      const ligadas = [...contadoItems, ...msiItems].filter(c => c.bonificacionId);
      bonificaciones.forEach(b => {
        const compras = ligadas.filter(c => c.bonificacionId === b.id);
        if (!compras.length) return;
        const { porCompra } = calcularDistribucion(b, compras, !!instMap[b.institucionId]?.bonificacionConIva);
        compras.forEach(c => _bonifLigadas.set(c.id, { bonif: b, d: porCompra.get(c.id) }));
      });
    }

    // ── Auto-crear / migrar pendientes para gastos fijos cuya fecha ya pasó ──
    {
      const _now   = new Date();
      const _year  = _now.getFullYear();
      const _month = _now.getMonth();
      const _mes   = toISODate(_now).slice(0, 7);
      const _hoy   = toISODate(_now);

      // Mapa de registros existentes para este mes por gastaFijoId
      const existeMap = new Map(
        gastosItems
          .filter(g => g.mes === _mes && g.gastaFijoId)
          .map(g => [g.gastaFijoId, g])
      );

      const nuevos   = [];
      const migrar   = []; // registros sin estado → actualizar a 'pendiente'
      const aBorrar  = []; // 'pendiente' creado antes de la regla vigente de disponibilidad

      gastosFijosItems.forEach(gasto => {
        const existente = existeMap.get(gasto.id);

        if (existente) {
          if (!existente.estado) {
            migrar.push(existente.id);
            existente.estado = 'pendiente';
            return;
          }
          // Autocorrección permanente, no un parche de una sola vez: si
          // `gastoFijoDisponible` cambia de criterio (como pasó al quitar que
          // "automático"/"retiro" estuvieran siempre disponibles antes de su
          // fecha), los documentos 'pendiente' ya creados bajo la regla vieja
          // no se re-evalúan solos — quedan "Por confirmar" para siempre
          // aunque su fecha todavía no llegue. Este chequeo corre cada vez que
          // se abre la pestaña Gastos y borra esos documentos prematuros con
          // el criterio VIGENTE; se vuelven a crear solos, ya bien, cuando
          // `gastoFijoDisponible` diga que sí les toca (mismo criterio que
          // usa el alta de `nuevos` más abajo). Déjalo aquí: si el criterio de
          // disponibilidad vuelve a cambiar en el futuro, esto limpia solo los
          // documentos que quedaron de la regla anterior.
          if (existente.estado === 'pendiente' && existente.fechaPago) {
            const fechaDoc = new Date(existente.fechaPago + 'T12:00:00');
            if (!gastoFijoDisponible(gasto.formaPago, fechaDoc, _hoy, festivosMX)) {
              aBorrar.push(existente.id);
            }
          }
          return;
        }

        const fecha = calcularFechaGastoMes(gasto, _year, _month, festivosMX);
        if (!fecha) return;
        const fechaISO = toISODate(fecha);
        if (!fechaISO.startsWith(_mes)) return;
        if (!gastoFijoDisponible(gasto.formaPago, fecha, _hoy, festivosMX)) return;

        nuevos.push({
          tipo: 'gastaFijo', estado: 'pendiente', mes: _mes,
          gastaFijoId: gasto.id, nombre: gasto.nombre,
          tarjetaId: gasto.tarjetaId || '',
          ...(gasto.numeroTarjeta ? { numeroTarjeta: gasto.numeroTarjeta } : {}),
          formaPago: gasto.formaPago || '',
          fechaPago: fechaISO,
          importe: Number(gasto.importe) || 0,
        });
      });

      await Promise.all([
        ...migrar.map(id => update('gastos', id, { estado: 'pendiente' })),
        ...aBorrar.map(id => remove('gastos', id).then(() => {
          const idx = gastosItems.findIndex(g => g.id === id);
          if (idx >= 0) gastosItems.splice(idx, 1);
        })),
        ...nuevos.map(d => create('gastos', d).then(id => gastosItems.push({ ...d, id }))),
      ]);
    }

    let tabActivo = initialTab;
    let filtroMsi = 'curso';

    const _mesActualStr   = toISODate(new Date()).slice(0, 7);
    let filtroContadoMes  = _mesActualStr;
    let filtroContadoTipo = 'pago';
    let filtroGastosMes   = _mesActualStr;
    let filtroGastosTipo  = 'pago';

    container.innerHTML = `
      <div class="page-header">
        <div class="page-header-text">
          <h2>Compras y Gastos</h2>
          <p id="compras-subtitle"></p>
        </div>
        <button class="btn btn-primary btn-sm" id="btn-nueva-compra">
          <i class="bi bi-plus-lg me-1"></i><span id="btn-nueva-label">Nueva Compra</span>
        </button>
      </div>
      <ul class="nav nav-tabs mb-3" id="compras-tabs">
        <li class="nav-item">
          <button class="nav-link active" data-tab="todas">Todas</button>
        </li>
        <li class="nav-item">
          <button class="nav-link" data-tab="contado">De Contado</button>
        </li>
        <li class="nav-item">
          <button class="nav-link" data-tab="plazos">A Plazos</button>
        </li>
        <li class="nav-item">
          <button class="nav-link" data-tab="gastos">Gastos</button>
        </li>
      </ul>
      <div id="compras-tab-content"></div>`;

    // ── De Contado ──────────────────────────────────────────────────────────────

    // Filtros de mes compartidos por De Contado, Gastos y Todas — `tipo` es
    // 'compra' (fecha de compra/gasto) o 'pago' (mes de la nómina que lo paga).

    const _contadoEnMes = (c, tipo, mes) => {
      if (tipo === 'compra') return (c.fechaCompra || '').slice(0, 7) === mes;
      const tc = cardMap[c.tarjetaId];
      // Diferido with pagos: each pago belongs to its own cycle — show when this cycle has pagos
      if (c.diferido && (pagosMap[c.id] || []).length > 0 && tc?.tipo === 'credito' && tc?.ciclo) {
        return _getPagosEnCiclo(pagosMap[c.id], tc, mes, festivosMX).length > 0;
      }
      // Mismo motor que Impacto (getContadoMes): respeta fechaEfectiva y
      // recorre al siguiente ciclo una diferida sin resolver cuyo pago ya
      // venció, en vez de duplicar esa lógica aparte y que se desincronice.
      if (tc?.tipo === 'credito' && tc?.ciclo) {
        return getContadoMes([c], c.tarjetaId, tc.ciclo, mes, festivosMX).length > 0;
      }
      return ((c.fechaEfectiva || c.fechaCompra) || '').slice(0, 7) === mes;
    };

    const _contadoVal = (c, tipo, mes) => {
      if (!c.diferido) return Number(c.total) || 0;
      const tc2 = cardMap[c.tarjetaId];
      const pp = (tipo === 'pago' && tc2?.ciclo)
        ? _getPagosEnCiclo(pagosMap[c.id], tc2, mes, festivosMX)
        : (pagosMap[c.id] || []);
      return pp.reduce((ps, p) => ps + (Number(p.monto) || 0), 0);
    };

    const _gastoEnMes = (g, tipo, mes) => {
      if (tipo === 'compra') return (g.fechaPago || '').slice(0, 7) === mes;
      const tc = cardMap[g.tarjetaId];
      if (tc?.tipo === 'credito' && tc?.ciclo && g.fechaPago) {
        const base = new Date(String(g.fechaPago).includes('T') ? g.fechaPago : g.fechaPago + 'T12:00:00');
        let yr = base.getFullYear(), mo = base.getMonth();
        let p = calcularMes(tc.ciclo, yr, mo, festivosMX);
        if (p.fechaCorte < base) { const nx = new Date(yr, mo + 1, 1); p = calcularMes(tc.ciclo, nx.getFullYear(), nx.getMonth(), festivosMX); }
        if (p.fechaPago) return toISODate(anteriorNomina(p.fechaPago, festivosMX) || p.fechaPago).slice(0, 7) === mes;
      }
      return (g.fechaPago || '').slice(0, 7) === mes;
    };

    const renderContado = () => {
      const contadoCollapsed = true;

      const filtered = contadoItems.filter(c => _contadoEnMes(c, filtroContadoTipo, filtroContadoMes));

      const byInst = {};
      filtered.forEach(c => {
        const card   = cardMap[c.tarjetaId];
        const instId = card?.institucionId || '__sin_inst__';
        if (!byInst[instId]) byInst[instId] = { inst: instMap[instId] || null, items: [] };
        byInst[instId].items.push(c);
      });

      const totalCompras = filtered.reduce((s, c) => s + _contadoVal(c, filtroContadoTipo, filtroContadoMes), 0);
      const groups       = Object.values(byInst)
        .filter(g => g.items.length > 0)
        .sort((a, b) => (a.inst?.nombre || '').localeCompare(b.inst?.nombre || '', 'es'));

      const subtitle = document.getElementById('compras-subtitle');
      if (subtitle) subtitle.textContent =
        `${filtered.length} compra${filtered.length !== 1 ? 's' : ''} · ${_labelMes(filtroContadoMes)}`;

      document.getElementById('compras-tab-content').innerHTML = `
        <div class="filter-bar d-flex align-items-center justify-content-between flex-wrap gap-2 mb-3">
          <div class="d-flex align-items-center gap-1">
            <button class="btn-icon" id="contado-mes-prev"><i class="bi bi-chevron-left"></i></button>
            <span class="fw-500" style="min-width:130px;text-align:center;text-transform:capitalize">${_labelMes(filtroContadoMes)}</span>
            <button class="btn-icon" id="contado-mes-next"><i class="bi bi-chevron-right"></i></button>
          </div>
          <div class="filter-chips">
            <button class="filter-chip ${filtroContadoTipo === 'compra' ? 'active' : ''}" data-tipo="compra">Fecha Compra</button>
            <button class="filter-chip ${filtroContadoTipo === 'pago'   ? 'active' : ''}" data-tipo="pago">Fecha Pago</button>
          </div>
        </div>
        <div class="row g-3 mb-4">
          <div class="col-6">
            <div class="metric-card">
              <div class="metric-icon tint-success">
                <i class="bi bi-cash-stack"></i>
              </div>
              <div class="metric-info">
                <div class="metric-value">${currency(totalCompras)}</div>
                <div class="metric-label">Total de compras</div>
              </div>
            </div>
          </div>
          <div class="col-6">
            <div class="metric-card">
              <div class="metric-icon tint-purple">
                <i class="bi bi-receipt"></i>
              </div>
              <div class="metric-info">
                <div class="metric-value">${filtered.length}</div>
                <div class="metric-label">Compras registradas</div>
              </div>
            </div>
          </div>
        </div>
        ${groups.length === 0
          ? `<div class="empty-state"><i class="bi bi-bag"></i><p>Sin compras de contado para este período</p></div>`
          : `<div class="d-flex justify-content-end mb-2">
              <button class="btn btn-link btn-sm p-0 text-muted" id="btn-toggle-contado">
                <i class="bi bi-arrows-${contadoCollapsed ? 'expand' : 'collapse'} me-1"></i>${contadoCollapsed ? 'Expandir todo' : 'Colapsar todo'}
              </button>
            </div>
            <div class="accordion" id="contado-accordion">
              ${groups.map((g, idx) => renderGroupContado(g, idx, cardMap, festivosMX, contadoCollapsed, pagosMap, expandedDiferidos, filtroContadoTipo === 'pago' ? filtroContadoMes : null, creditosMap)).join('')}
            </div>`
        }`;

      const content = document.getElementById('compras-tab-content');

      content.querySelector('#contado-mes-prev')?.addEventListener('click', () => { filtroContadoMes = _mesAnterior(filtroContadoMes); renderContado(); });
      content.querySelector('#contado-mes-next')?.addEventListener('click', () => { filtroContadoMes = _mesSiguiente(filtroContadoMes); renderContado(); });
      content.querySelectorAll('.filter-chips .filter-chip[data-tipo]').forEach(btn =>
        btn.addEventListener('click', () => { filtroContadoTipo = btn.dataset.tipo; renderContado(); }));

      const btnToggleContado = content.querySelector('#btn-toggle-contado');
      if (btnToggleContado) {
        btnToggleContado.addEventListener('click', () => {
          const panels = content.querySelectorAll('#contado-accordion .accordion-collapse');
          const allOpen = [...panels].every(el => el.classList.contains('show'));
          panels.forEach(el => {
            bootstrap.Collapse.getOrCreateInstance(el, { toggle: false })[allOpen ? 'hide' : 'show']();
          });
          btnToggleContado.innerHTML = allOpen
            ? `<i class="bi bi-arrows-expand me-1"></i>Expandir todo`
            : `<i class="bi bi-arrows-collapse me-1"></i>Colapsar todo`;
        });
      }

      content.querySelectorAll('.btn-edit-contado').forEach(btn =>
        btn.addEventListener('click', e => {
          e.stopPropagation();
          showModalContado(
            contadoItems.find(c => c.id === btn.dataset.id),
            instituciones, tarjetas, pagosDiferidos,
            () => renderView(container, 'contado')
          );
        }));

      content.querySelectorAll('.btn-del-contado').forEach(btn =>
        btn.addEventListener('click', async e => {
          e.stopPropagation();
          const c = contadoItems.find(x => x.id === btn.dataset.id);
          if (!confirmDelete(c.compra)) return;
          await remove('contado', c.id);
          contadoItems.splice(contadoItems.findIndex(x => x.id === c.id), 1);
          toast('Compra eliminada');
          renderContado();
        }));

      content.querySelectorAll('[data-toggle-diferido]').forEach(row =>
        row.addEventListener('click', e => {
          if (e.target.closest('a,button')) return;
          e.stopPropagation();
          const id = row.dataset.toggleDiferido;
          const isExpanding = !expandedDiferidos.has(id);
          if (isExpanding) expandedDiferidos.add(id); else expandedDiferidos.delete(id);

          const iconEl = row.querySelector('[data-dif-icon]');
          if (iconEl) iconEl.textContent = isExpanding ? '▼' : '▶';

          const tbody = row.closest('tbody');
          tbody.querySelectorAll(`[data-pago-de="${id}"]`).forEach(r => r.remove());

          if (isExpanding) {
            const compra = contadoItems.find(x => x.id === id);
            if (!compra) return;
            const tc = cardMap[compra.tarjetaId];
            const _allPagos = pagosDiferidos.filter(p => p.compraId === id);
            const pagos = (filtroContadoTipo === 'pago' && tc?.ciclo)
              ? _getPagosEnCiclo(_allPagos, tc, filtroContadoMes, festivosMX)
              : _allPagos;
            pagos.sort((a, b) => (b.fecha || '').localeCompare(a.fecha || ''));
            const childHtml = pagos.map(p => `
              <tr data-pago-de="${id}" class="row-highlight">
                <td style="padding-left:28px;color:var(--text-muted);font-size:0.85rem">└ Pago ${fmtDate(p.fecha)}</td>
                <td></td>
                <td style="white-space:nowrap">${p.fecha ? fmtDate(p.fecha) : '—'}</td>
                <td>—</td>
                <td class="text-end">${currency(p.monto)}</td>
                <td>
                  <div class="d-flex gap-1">
                    <button class="btn-icon btn-edit-pago-diferido" data-id="${p.id}"><i class="bi bi-pencil"></i></button>
                    <button class="btn-icon danger btn-del-pago-diferido" data-id="${p.id}" data-compra-id="${id}"><i class="bi bi-trash3"></i></button>
                  </div>
                </td>
              </tr>`).join('');
            if (childHtml) {
              row.insertAdjacentHTML('afterend', childHtml);
              tbody.querySelectorAll(`[data-pago-de="${id}"] .btn-edit-pago-diferido`).forEach(btn =>
                btn.addEventListener('click', e => {
                  e.stopPropagation();
                  const pago = pagosDiferidos.find(x => x.id === btn.dataset.id);
                  if (!pago) return;
                  _showModalPagoDiferido(pago, compra, 'contado', pagosDiferidos,
                    () => _rerenderAcordeon('contado-accordion', renderContado));
                }));
              tbody.querySelectorAll(`[data-pago-de="${id}"] .btn-del-pago-diferido`).forEach(btn =>
                btn.addEventListener('click', async e => {
                  e.stopPropagation();
                  const pagoId = btn.dataset.id;
                  if (!confirm('¿Eliminar este pago?')) return;
                  await remove('pagosDiferidos', pagoId);
                  pagosDiferidos.splice(pagosDiferidos.findIndex(x => x.id === pagoId), 1);
                  compra.total = _recalcTotalDiferido(compra, pagosDiferidos);
                  await update('contado', compra.id, { total: compra.total });
                  toast('Pago eliminado');
                  _rerenderAcordeon('contado-accordion', renderContado);
                }));
            }
          }
        }));

      content.querySelectorAll('.btn-credito-compra').forEach(btn =>
        btn.addEventListener('click', e => {
          e.stopPropagation();
          const compra = contadoItems.find(x => x.id === btn.dataset.id);
          if (!compra) return;
          _showModalCredito(compra, 'contado', creditosTarjeta, () => {
            _rebuildCreditosMap();
            _rerenderAcordeon('contado-accordion', renderContado);
          });
        }));

      content.querySelectorAll('.btn-add-pago-diferido').forEach(btn =>
        btn.addEventListener('click', e => {
          e.stopPropagation();
          const compraId = btn.dataset.id;
          const coleccion = btn.dataset.coleccion || 'contado';
          const compra = contadoItems.find(x => x.id === compraId);
          if (!compra) return;
          _showModalPagoDiferido(null, compra, coleccion, pagosDiferidos, () => {
            expandedDiferidos.add(compraId);
            _rerenderAcordeon('contado-accordion', renderContado);
          });
        }));

      content.querySelectorAll('.btn-edit-pago-diferido').forEach(btn =>
        btn.addEventListener('click', e => {
          e.stopPropagation();
          const pago = pagosDiferidos.find(x => x.id === btn.dataset.id);
          if (!pago) return;
          const coleccion = pago.compraColeccion || 'contado';
          const compra = contadoItems.find(x => x.id === pago.compraId);
          _showModalPagoDiferido(pago, compra, coleccion, pagosDiferidos,
            () => _rerenderAcordeon('contado-accordion', renderContado));
        }));

      content.querySelectorAll('.btn-del-pago-diferido').forEach(btn =>
        btn.addEventListener('click', async e => {
          e.stopPropagation();
          const pagoId = btn.dataset.id;
          const compraId = btn.dataset.compraId;
          if (!confirm('¿Eliminar este pago?')) return;
          await _eliminarPagoDiferido(pagoId, contadoItems.find(x => x.id === compraId), 'contado');
          _rerenderAcordeon('contado-accordion', renderContado);
        }));

      content.querySelectorAll('.btn-csv-contado').forEach(btn =>
        btn.addEventListener('click', e => {
          e.stopPropagation();
          const grupo = groups[Number(btn.dataset.groupIdx)];
          if (!grupo) return;
          const _cardLabel = c => {
            const tc   = cardMap[c.tarjetaId];
            const nums = Array.isArray(tc?.numeros) ? tc.numeros : [];
            const n    = numeroPorDefecto(nums);
            const l4   = n ? String(n.numero).replace(/\s/g, '').slice(-4) : '';
            return { tc, label: tc ? `${tc.nombre}${l4 ? ' ···' + l4 : ''}` : '' };
          };
          const sorted = [...grupo.items].sort((a, b) => (b.fechaCompra || '').localeCompare(a.fechaCompra || ''));
          const mainRows = sorted.map(c => {
            const { tc, label } = _cardLabel(c);
            let fechaPago = '';
            if (tc?.ciclo && c.fechaCompra) {
              const d = new Date(String(c.fechaCompra).includes('T') ? c.fechaCompra : c.fechaCompra + 'T12:00:00');
              let y = d.getFullYear(), mo = d.getMonth();
              let p = calcularMes(tc.ciclo, y, mo, festivosMX);
              if (p.fechaCorte < d) { const nx = new Date(y, mo + 1, 1); p = calcularMes(tc.ciclo, nx.getFullYear(), nx.getMonth(), festivosMX); }
              if (p.fechaPago) fechaPago = toISODate(p.fechaPago);
            }
            const totalCompra   = c.diferido ? (Number(c.totalDiferido || c.total) || 0) : (Number(c.total) || 0);
            const pagosSumC     = c.diferido ? (pagosMap[c.id] || []).reduce((s, p) => s + (Number(p.monto) || 0), 0) : 0;
            const pendiente     = c.diferido ? Math.max(0, totalCompra - pagosSumC) : 0;
            const impactoC      = c.diferido ? pagosSumC : (Number(c.total) || 0);
            return {
              'Compra':        c.compra || '',
              'Tarjeta':       label,
              'Fecha Compra':  (c.fechaCompra || '').slice(0, 10),
              'Fecha Pago':    fechaPago,
              'Total Compra':  totalCompra.toFixed(2),
              'Pendiente':     c.diferido ? pendiente.toFixed(2) : '',
              'Impacto':       impactoC.toFixed(2),
              'Diferido':      c.diferido ? 'Sí' : 'No',
            };
          });
          const pagoRows = [];
          sorted.filter(c => c.diferido).forEach(c => {
            const { label } = _cardLabel(c);
            (pagosMap[c.id] || [])
              .sort((a, b) => (b.fecha || '').localeCompare(a.fecha || ''))
              .forEach(p => pagoRows.push({
                'Compra Padre':  c.compra || '',
                'Tarjeta':       label,
                'Fecha':         (p.fecha || '').slice(0, 10),
                'Monto':         (Number(p.monto) || 0).toFixed(2),
              }));
          });
          _downloadCSV(
            `contado_${(grupo.inst?.nombre || 'tarjeta').replace(/\s+/g, '_')}_${filtroContadoMes}.csv`,
            [
              { title: 'Compras', rows: mainRows },
              ...(pagoRows.length ? [{ title: 'Pagos Diferidos', rows: pagoRows }] : []),
            ]
          );
        }));
    };

    // ── A Plazos ────────────────────────────────────────────────────────────────

    const renderPlazos = (filtro) => {
      const plazosCollapsed = true;
      const filtered = msiItems.filter(m => {
        if (filtro === 'curso')      return !m.liquidado;
        if (filtro === 'liquidados') return !!m.liquidado;
        return true;
      }).sort((a, b) => (b.fechaCompra || '').localeCompare(a.fechaCompra || ''));

      const byInst = {};
      filtered.forEach(m => {
        const card   = cardMap[m.tarjetaId];
        const instId = card?.institucionId || '__sin_inst__';
        if (!byInst[instId]) byInst[instId] = { inst: instMap[instId] || null, items: [] };
        byInst[instId].items.push(m);
      });

      const mostrarTotal     = filtro !== 'curso';
      const deudaTotal       = filtered.reduce((s, m) => s + (Number(m.restante) || 0), 0);
      const mensualidadTotal = filtered.reduce((s, m) => s + (Number(m.mensualidad) || 0), 0);
      const totalCompras     = filtered.reduce((s, m) => s + (Number(m.total) || 0), 0);
      const groups           = Object.values(byInst)
        .filter(g => g.items.length > 0)
        .sort((a, b) => (a.inst?.nombre || '').localeCompare(b.inst?.nombre || '', 'es'));

      const subtitle = document.getElementById('compras-subtitle');
      if (subtitle) {
        const label = filtro === 'curso' ? 'en curso' : filtro === 'liquidados' ? 'completadas' : 'en total';
        subtitle.textContent = `${filtered.length} compra${filtered.length !== 1 ? 's' : ''} a plazos ${label}`;
      }

      const emptyMsg = filtro === 'liquidados' ? 'Sin compras a plazos completadas'
        : filtro === 'curso' ? 'Sin compras a plazos en curso'
        : 'Sin compras a plazos registradas';

      const metricsHtml = mostrarTotal ? `
        <div class="col-6">
          <div class="metric-card">
            <div class="metric-icon tint-success">
              <i class="bi bi-cash-stack"></i>
            </div>
            <div class="metric-info">
              <div class="metric-value">${currency(totalCompras)}</div>
              <div class="metric-label">Total de compras</div>
            </div>
          </div>
        </div>
        <div class="col-6">
          <div class="metric-card">
            <div class="metric-icon tint-purple">
              <i class="bi bi-receipt"></i>
            </div>
            <div class="metric-info">
              <div class="metric-value">${filtered.length}</div>
              <div class="metric-label">${filtro === 'liquidados' ? 'Compras completadas' : 'Compras registradas'}</div>
            </div>
          </div>
        </div>` : `
        <div class="col-6">
          <div class="metric-card">
            <div class="metric-icon tint-danger">
              <i class="bi bi-credit-card-fill"></i>
            </div>
            <div class="metric-info">
              <div class="metric-value">${currency(deudaTotal)}</div>
              <div class="metric-label">Deuda total restante</div>
            </div>
          </div>
        </div>
        <div class="col-6">
          <div class="metric-card">
            <div class="metric-icon tint-info">
              <i class="bi bi-calendar-check"></i>
            </div>
            <div class="metric-info">
              <div class="metric-value">${currency(mensualidadTotal)}</div>
              <div class="metric-label">Mensualidad combinada</div>
            </div>
          </div>
        </div>`;

      document.getElementById('compras-tab-content').innerHTML = `
        <div class="filter-bar">
          <div class="filter-chips" id="filtro-msi">
            <button class="filter-chip ${filtro === 'curso'      ? 'active' : ''}" data-filtro="curso">En curso</button>
            <button class="filter-chip ${filtro === 'liquidados' ? 'active' : ''}" data-filtro="liquidados">Completados</button>
            <button class="filter-chip ${filtro === 'todos'      ? 'active' : ''}" data-filtro="todos">Todos</button>
          </div>
        </div>
        <div class="row g-3 mb-4">${metricsHtml}</div>
        ${groups.length === 0
          ? `<div class="empty-state"><i class="bi bi-calendar-x"></i><p>${emptyMsg}</p></div>`
          : `<div class="d-flex justify-content-end mb-2">
              <button class="btn btn-link btn-sm p-0 text-muted" id="btn-toggle-plazos">
                <i class="bi bi-arrows-${plazosCollapsed ? 'expand' : 'collapse'} me-1"></i>${plazosCollapsed ? 'Expandir todo' : 'Colapsar todo'}
              </button>
            </div>
            <div class="accordion" id="msi-accordion">
              ${groups.map((g, idx) => renderGroupMsi(g, idx, cardMap, festivosMX, filtro, plazosCollapsed, pagosMap, expandedDiferidos, creditosMap)).join('')}
            </div>`
        }`;

      const content = document.getElementById('compras-tab-content');

      const btnTogglePlazos = content.querySelector('#btn-toggle-plazos');
      if (btnTogglePlazos) {
        btnTogglePlazos.addEventListener('click', () => {
          const panels = content.querySelectorAll('#msi-accordion .accordion-collapse');
          const allOpen = [...panels].every(el => el.classList.contains('show'));
          panels.forEach(el => {
            bootstrap.Collapse.getOrCreateInstance(el, { toggle: false })[allOpen ? 'hide' : 'show']();
          });
          btnTogglePlazos.innerHTML = allOpen
            ? `<i class="bi bi-arrows-expand me-1"></i>Expandir todo`
            : `<i class="bi bi-arrows-collapse me-1"></i>Colapsar todo`;
        });
      }

      content.querySelectorAll('#filtro-msi [data-filtro]').forEach(btn =>
        btn.addEventListener('click', () => {
          filtroMsi = btn.dataset.filtro;
          renderPlazos(filtroMsi);
        }));

      content.querySelectorAll('.btn-pagar-msi').forEach(btn =>
        btn.addEventListener('click', async e => {
          e.stopPropagation();
          const m = msiItems.find(x => x.id === btn.dataset.id);
          if (!m) return;
          const nuevosMeses   = (Number(m.mesesPagados) || 0) + 1;
          const restanteBase  = m.restante != null
            ? Number(m.restante)
            : Math.max(0, (Number(m.total) || 0) - (Number(m.mensualidad) || 0) * (Number(m.mesesPagados) || 0));
          const nuevoRestante = r2(Math.max(0, restanteBase - (Number(m.mensualidad) || 0)));
          const mensualidad   = Number(m.mensualidad) || 0;

          const ops = [update('msi', m.id, { mesesPagados: nuevosMeses, restante: nuevoRestante })];

          // Sumar mensualidad al saldo disponible de la tarjeta (sin tocar fechaActualizacionSaldo)
          // — sin superar el límite; el excedente se registra como saldo a favor.
          const tc = cardMap[m.tarjetaId];
          if (tc && tc.saldoDisponible != null && mensualidad > 0) {
            const { disponible, excedente } = limitarDisponible(Number(tc.saldoDisponible) + mensualidad, tc.limiteTotal);
            ops.push(update('tarjetas', tc.id, { saldoDisponible: disponible }));
            tc.saldoDisponible = disponible; // actualizar en memoria
            if (excedente > 0) {
              ops.push(create('creditosTarjeta', {
                tarjetaId: tc.id, fecha: new Date().toISOString(),
                monto: excedente, origen: 'excedente',
                nota: 'Excedente automático: el pago de mensualidad superó el límite total',
              }));
            }
          }

          await Promise.all(ops);
          Object.assign(m, { mesesPagados: nuevosMeses, restante: nuevoRestante });
          toast('Mensualidad registrada');
          if (nuevosMeses >= Number(m.mesesTotal) && !m.liquidado) {
            setTimeout(() => {
              if (confirm(`"${m.compra}" tiene todos sus meses pagados.\n¿Marcarla como completada?`)) {
                const fechaLiquidacion = toISODate(new Date());
                update('msi', m.id, { liquidado: true, restante: 0, fechaLiquidacion })
                  .then(() => { Object.assign(m, { liquidado: true, restante: 0, fechaLiquidacion }); toast('Compra completada'); renderPlazos(filtroMsi); })
                  .catch(err => toast('Error: ' + err.message, 'danger'));
              } else { renderPlazos(filtroMsi); }
            }, 300);
          } else {
            renderPlazos(filtroMsi);
          }
        }));

      content.querySelectorAll('.btn-quitar-sin-cobro').forEach(btn =>
        btn.addEventListener('click', async e => {
          e.stopPropagation();
          const m = msiItems.find(x => x.id === btn.dataset.id);
          if (!m) return;
          if (!confirm(`¿Regresar "${m.compra}" a su calendario original en ${fmtMonth(btn.dataset.mes)}?\n\nLos meses pagados no cambian.`)) return;
          const mesesSinCobro = m.mesesSinCobro.filter(x => x !== btn.dataset.mes);
          await update('msi', m.id, { mesesSinCobro });
          m.mesesSinCobro = mesesSinCobro;
          toast('Calendario restaurado');
          renderPlazos(filtroMsi);
        }));

      content.querySelectorAll('.btn-edit-msi').forEach(btn =>
        btn.addEventListener('click', e => {
          e.stopPropagation();
          showModalMsi(
            msiItems.find(m => m.id === btn.dataset.id),
            instituciones, tarjetas, pagosDiferidos,
            () => renderView(container, 'plazos')
          );
        }));

      content.querySelectorAll('.btn-del-msi').forEach(btn =>
        btn.addEventListener('click', async e => {
          e.stopPropagation();
          const m = msiItems.find(x => x.id === btn.dataset.id);
          if (!confirmDelete(m.compra)) return;
          await remove('msi', m.id);
          msiItems.splice(msiItems.findIndex(x => x.id === m.id), 1);
          toast('Compra eliminada');
          renderPlazos(filtroMsi);
        }));

      content.querySelectorAll('.btn-credito-compra').forEach(btn =>
        btn.addEventListener('click', e => {
          e.stopPropagation();
          const compra = msiItems.find(x => x.id === btn.dataset.id);
          if (!compra) return;
          _showModalCredito(compra, 'msi', creditosTarjeta, () => {
            _rebuildCreditosMap();
            _rerenderAcordeon('msi-accordion', () => renderPlazos(filtroMsi));
          });
        }));

      content.querySelectorAll('.btn-liquidar-msi').forEach(btn =>
        btn.addEventListener('click', async e => {
          e.stopPropagation();
          const m = msiItems.find(x => x.id === btn.dataset.id);
          if (!m) return;
          if (!confirm(`¿Marcar "${m.compra}" como completada?\n\nSe marcará como pagada en su totalidad.`)) return;
          const fechaLiquidacion = toISODate(new Date());
          await update('msi', m.id, { liquidado: true, mesesPagados: m.mesesTotal, restante: 0, fechaLiquidacion });
          Object.assign(m, { liquidado: true, mesesPagados: m.mesesTotal, restante: 0, fechaLiquidacion });
          toast('Compra completada');
          renderPlazos(filtroMsi);
        }));

      content.querySelectorAll('[data-toggle-diferido-msi]').forEach(row =>
        row.addEventListener('click', e => {
          if (e.target.closest('a,button')) return;
          e.stopPropagation();
          const id = row.dataset.toggleDiferidoMsi;
          if (expandedDiferidos.has(id)) expandedDiferidos.delete(id);
          else expandedDiferidos.add(id);
          _rerenderAcordeon('msi-accordion', () => renderPlazos(filtroMsi));
        }));

      content.querySelectorAll('.btn-add-pago-diferido-msi').forEach(btn =>
        btn.addEventListener('click', e => {
          e.stopPropagation();
          const compraId = btn.dataset.id;
          const compra = msiItems.find(x => x.id === compraId);
          if (!compra) return;
          _showModalPagoDiferido(null, compra, 'msi', pagosDiferidos, () => {
            expandedDiferidos.add(compraId);
            _rerenderAcordeon('msi-accordion', () => renderPlazos(filtroMsi));
          });
        }));

      content.querySelectorAll('.btn-edit-pago-diferido-msi').forEach(btn =>
        btn.addEventListener('click', e => {
          e.stopPropagation();
          const pago = pagosDiferidos.find(x => x.id === btn.dataset.id);
          if (!pago) return;
          const compra = msiItems.find(x => x.id === pago.compraId);
          _showModalPagoDiferido(pago, compra, 'msi', pagosDiferidos,
            () => _rerenderAcordeon('msi-accordion', () => renderPlazos(filtroMsi)));
        }));

      content.querySelectorAll('.btn-del-pago-diferido-msi').forEach(btn =>
        btn.addEventListener('click', async e => {
          e.stopPropagation();
          const pagoId  = btn.dataset.id;
          const compraId = btn.dataset.compraId;
          if (!confirm('¿Eliminar este pago?')) return;
          await _eliminarPagoDiferido(pagoId, msiItems.find(x => x.id === compraId), 'msi');
          _rerenderAcordeon('msi-accordion', () => renderPlazos(filtroMsi));
        }));

      content.querySelectorAll('.btn-csv-msi').forEach(btn =>
        btn.addEventListener('click', e => {
          e.stopPropagation();
          const grupo = groups[Number(btn.dataset.groupIdx)];
          if (!grupo) return;
          const _cardLabel = m => {
            const tc   = cardMap[m.tarjetaId];
            const nums = Array.isArray(tc?.numeros) ? tc.numeros : [];
            const n    = numeroPorDefecto(nums);
            const l4   = n ? String(n.numero).replace(/\s/g, '').slice(-4) : '';
            return { tc, label: tc ? `${tc.nombre}${l4 ? ' ···' + l4 : ''}` : '' };
          };
          const sorted = [...grupo.items].sort((a, b) => (b.fechaCompra || '').localeCompare(a.fechaCompra || ''));
          const mainRows = sorted.map(m => {
            const { label } = _cardLabel(m);
            const pagosSumM = m.diferido
              ? (pagosMap[m.id] || []).reduce((s, p) => s + (Number(p.mensualidad ?? m.mensualidad ?? p.monto) || 0), 0)
              : 0;
            const impactoM  = m.diferido ? pagosSumM : (Number(m.mensualidad) || 0);
            return {
              'Compra':        m.compra || '',
              'Tarjeta':       label,
              'Fecha Compra':  (m.fechaCompra || '').slice(0, 10),
              'Mensualidad':   (Number(m.mensualidad) || 0).toFixed(2),
              'Meses Pagados': Number(m.mesesPagados) || 0,
              'Meses Total':   Number(m.mesesTotal) || 0,
              'Restante':      (Number(m.restante) || 0).toFixed(2),
              'Total':         (Number(m.total) || 0).toFixed(2),
              'Diferido':      m.diferido ? 'Sí' : 'No',
              'Completado':    m.liquidado ? 'Sí' : 'No',
              'Impacto':       impactoM.toFixed(2),
            };
          });
          const pagoRows = [];
          sorted.filter(m => m.diferido).forEach(m => {
            const { label } = _cardLabel(m);
            (pagosMap[m.id] || [])
              .sort((a, b) => (b.fecha || '').localeCompare(a.fecha || ''))
              .forEach(p => pagoRows.push({
                'Compra Padre':  m.compra || '',
                'Tarjeta':       label,
                'Fecha':         (p.fecha || '').slice(0, 10),
                'Mensualidad':   (Number(p.mensualidad ?? m.mensualidad) || 0).toFixed(2),
                'Meses Pagados': Number(p.mesesPagados) || 0,
                'Restante':      (Number(p.restante) || 0).toFixed(2),
                'Monto':         (Number(p.monto) || 0).toFixed(2),
              }));
          });
          _downloadCSV(
            `plazos_${(grupo.inst?.nombre || 'tarjeta').replace(/\s+/g, '_')}_${filtro}.csv`,
            [
              { title: 'Compras a Plazos', rows: mainRows },
              ...(pagoRows.length ? [{ title: 'Pagos Diferidos', rows: pagoRows }] : []),
            ]
          );
        }));

      content.querySelectorAll('.btn-edit-pago-msi-plan').forEach(btn =>
        btn.addEventListener('click', e => {
          e.stopPropagation();
          const pago  = pagosDiferidos.find(x => x.id === btn.dataset.id);
          if (!pago) return;
          const compra = msiItems.find(x => x.id === pago.compraId);
          _showModalEditPagoPlan(pago, compra, pagosDiferidos,
            () => _rerenderAcordeon('msi-accordion', () => renderPlazos(filtroMsi)));
        }));

      content.querySelectorAll('.btn-pagar-cuota-diferido').forEach(btn =>
        btn.addEventListener('click', async e => {
          e.stopPropagation();
          const pago   = pagosDiferidos.find(x => x.id === btn.dataset.id);
          const compra = msiItems.find(x => x.id === btn.dataset.compraId);
          if (!pago || !compra) return;
          await _pagarCuotaDiferido(pago, compra);
          _rerenderAcordeon('msi-accordion', () => renderPlazos(filtroMsi));
        }));
    };

    // ── Tab switching ───────────────────────────────────────────────────────────

    const renderTab = (tab) => {
      document.querySelectorAll('#compras-tabs .nav-link').forEach(b =>
        b.classList.toggle('active', b.dataset.tab === tab));
      const labels = { todas: 'Nueva Compra', contado: 'Nueva Compra', plazos: 'Nueva Compra MSI', gastos: 'Nuevo Gasto' };
      document.getElementById('btn-nueva-label').textContent = labels[tab] || 'Nueva Compra';
      if (tab === 'todas')        renderTodas();
      else if (tab === 'contado') renderContado();
      else if (tab === 'plazos') renderPlazos(filtroMsi);
      else                       renderGastos();
    };

    document.getElementById('compras-tabs').addEventListener('click', e => {
      const btn = e.target.closest('[data-tab]');
      if (!btn) return;
      tabActivo = btn.dataset.tab;
      renderTab(tabActivo);
    });

    // ── Tabla mixta (pestaña Todas) ─────────────────────────────────────────────

    /** Minúsculas y sin acentos, para buscar. */
    const _norm = s => String(s ?? '').normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();

    /**
     * Número de tarjeta con que se hizo el cargo: últimos 4 dígitos y formato
     * ('fisica' | 'digital'). Solo se guarda `numeroTarjeta`, así que el formato se
     * deduce buscándolo entre los números de la tarjeta (física primero, como el
     * select del modal, por si ambas comparten número). Sin número guardado se usa
     * el mismo número por defecto que las demás tablas (física, si no la primera).
     */
    const _numeroCargo = (item, tc) => {
      const limpio = s => String(s || '').replace(/\s/g, '');
      const nums = (Array.isArray(tc?.numeros) ? tc.numeros : []).filter(n => n.numero);
      const ordenados = [...nums.filter(n => n.formato === 'fisica'), ...nums.filter(n => n.formato !== 'fisica')];
      if (item.numeroTarjeta) {
        const n = ordenados.find(x => limpio(x.numero) === limpio(item.numeroTarjeta));
        return { l4: limpio(item.numeroTarjeta).slice(-4), formato: n?.formato || null };
      }
      const n = numeroPorDefecto(nums);
      return n ? { l4: limpio(n.numero).slice(-4), formato: n.formato } : { l4: '', formato: null };
    };

    const TIPO_BADGE = {
      contado: '<span class="badge bg-success-subtle text-success">De Contado</span>',
      plazos:  '<span class="badge bg-primary-subtle text-primary">A Plazos</span>',
      gastos:  '<span class="badge bg-warning-subtle text-warning-emphasis">Gasto</span>',
    };

    /**
     * Meses pagados de una compra a plazos. Una diferida lleva las cuotas en cada
     * pago registrado (cada uno a `mesesTotal`), así que se suman las de todos —
     * mismo criterio que la barra de progreso de la pestaña A Plazos.
     */
    const _progresoPlazo = m => {
      const mesesTotal = Number(m.mesesTotal) || 0;
      const pagos = m.diferido ? (pagosMap[m.id] || []) : null;
      const pagados = pagos ? pagos.reduce((s, p) => s + (Number(p.mesesPagados) || 0), 0) : Number(m.mesesPagados) || 0;
      const total   = pagos ? mesesTotal * Math.max(1, pagos.length) : mesesTotal;
      const pct  = m.liquidado ? 100 : Math.min(100, Math.round(pagados / (total || 1) * 100));
      return { pagados: m.liquidado ? total : pagados, total, pct, done: pct >= 100, unidad: pagos && pagos.length > 1 ? 'cuotas' : 'meses' };
    };

    /** Progreso (barra + meses) de una compra a plazos, para la celda de descripción. */
    const _progresoPlazoHtml = m => {
      const pr = _progresoPlazo(m);
      return `
        <div class="d-flex align-items-center gap-2 mt-1">
          <div class="progress" style="width:90px;height:6px" title="${pr.pct}% pagado">
            <div class="progress-bar ${pr.done ? 'bg-success' : 'bg-primary'}" style="width:${pr.pct}%"></div>
          </div>
          <small class="text-muted" style="white-space:nowrap">${pr.pagados}/${pr.total} ${pr.unidad}${m.liquidado ? ' · Completada' : ''}</small>
        </div>`;
    };

    /**
     * Celda "Monto". Cuando el monto mostrado es el total de la compra
     * (`montoEsTotal`), la bonificación se pinta igual que en De Contado / A Plazos
     * (`_bonifTotal`: neto, total tachado y detalle). Si es una parte (mensualidad,
     * pagos del ciclo) la bonificación no aplica sobre ese número: solo se indica
     * con el regalo. En compras a plazos la celda abre el detalle de montos.
     */
    const _montoMixtaCell = (f, i) => {
      const tc = cardMap[f.tarjetaId];
      const b  = _bonifInfo(f.item);
      let monto;
      if (f.montoEsTotal) {
        monto = _bonifTotal(f.item, f.total, !!tc?.inst?.bonificacionConIva);
      } else {
        const cls = !b ? '' : b.aplicada ? 'text-success' : b.fechaMaxima < toISODate(new Date()) ? 'text-danger' : 'text-warning';
        monto = `<span class="fw-bold">${currency(f.total)}</span>${b ? ` <i class="bi bi-gift ${cls}" style="font-size:0.75rem" title="Tiene bonificación sobre el total de la compra"></i>` : ''}`;
      }
      const nota = f.totalNota ? `<br><small class="text-muted">${f.totalNota}</small>` : '';
      return f.tipo === 'plazos'
        ? `<td class="text-end mx-montos" data-i="${i}" role="button" title="Ver montos">${monto}${nota}</td>`
        : `<td class="text-end">${monto}${nota}</td>`;
    };

    /** Celda "Fecha Pago"; en compras a plazos abre primer / próximo / último pago. */
    const _fechaPagoMixtaCell = (f, i) => f.tipo === 'plazos'
      ? `<td style="white-space:nowrap" class="mx-fechas" data-i="${i}" role="button" title="Ver fechas de pago">${f.pagoHtml || '—'}</td>`
      : `<td style="white-space:nowrap">${f.pagoHtml || '—'}</td>`;

    /** Mensualidad, restante y total de una compra a plazos (mismas cuentas que la pestaña A Plazos). */
    const _montosPlazo = m => {
      if (!m.diferido) {
        const mensualidad = Number(m.mensualidad) || 0;
        const restante = m.liquidado ? 0 : m.restante != null
          ? Number(m.restante)
          : Math.max(0, (Number(m.total) || 0) - mensualidad * (Number(m.mesesPagados) || 0));
        return { mensualidad, restante, total: Number(m.total) || 0 };
      }
      const pagos     = pagosMap[m.id] || [];
      const pendiente = Number(m.total) || 0;
      const mensDe    = p => Number(p.mensualidad != null ? p.mensualidad : m.mensualidad) || 0;
      const mensualidad = pagos.reduce((s, p) => s + mensDe(p), 0) + (pendiente > 0 && m.mesesTotal ? pendiente / m.mesesTotal : 0);
      const restante = pagos.reduce((s, p) => s + (p.restante != null
        ? Number(p.restante)
        : Math.max(0, Number(p.monto) - mensDe(p) * (Number(p.mesesPagados) || 0))), 0) + pendiente;
      const total = Number(m.totalDiferido) || (pendiente + pagos.reduce((s, p) => s + (Number(p.monto) || 0), 0));
      return { mensualidad, restante, total };
    };

    /**
     * Primer, próximo y último pago (fecha límite) de una compra a plazos. Una
     * diferida tiene un plan por cada pago registrado: se toma el primero más
     * temprano, el último más tardío y el próximo más cercano, como en A Plazos.
     */
    const _fechasPlazo = m => {
      const tc = cardMap[m.tarjetaId];
      const n  = Number(m.mesesTotal) || 0;
      if (!tc?.ciclo || !n) return { primer: null, proximo: null, ultimo: null };
      const planes = m.diferido
        ? (pagosMap[m.id] || []).map(p => ({ fecha: p.fecha, pagados: Number(p.mesesPagados) || 0 }))
        : [{ fecha: m.fechaEfectiva || m.fechaCompra, pagados: Number(m.mesesPagados) || 0, sinCobro: m.mesesSinCobro }];
      let primer = null, proximo = null, ultimo = null;
      for (const pl of planes) {
        const { primerPago, ultimoPago, periodos } = calcularPagos(tc.ciclo, pl.fecha, n, festivosMX, pl.sinCobro);
        if (primerPago && (!primer || primerPago < primer)) primer = primerPago;
        if (ultimoPago && (!ultimo || ultimoPago > ultimo)) ultimo = ultimoPago;
        if (!m.liquidado && pl.pagados < n) {
          const pp = periodos[pl.pagados];
          if (pp?.fechaPago && (!proximo || pp.fechaPago < proximo)) proximo = pp.fechaPago;
        }
      }
      return { primer, proximo, ultimo };
    };

    const _filaDetalle = (label, valor) => `
      <div class="d-flex justify-content-between align-items-start gap-3 py-2 border-bottom">
        <span class="text-muted">${label}</span><span class="text-end">${valor}</span>
      </div>`;

    const _modalMontosPlazo = m => {
      const tc = cardMap[m.tarjetaId];
      const { mensualidad, restante, total } = _montosPlazo(m);
      const pr = _progresoPlazo(m);
      openModal({
        title: `${m.compra} — Montos`,
        body: `
          ${_filaDetalle('Mensualidad', `<span class="fw-bold">${currency(mensualidad)}</span>`)}
          ${_filaDetalle('Restante', restante <= 0 ? '<span class="text-success">✓ Pagado</span>' : `<span class="fw-bold">${currency(restante)}</span>`)}
          ${_filaDetalle('Total', _bonifTotal(m, total, !!tc?.inst?.bonificacionConIva))}
          ${_filaDetalle('Meses pagados', `${pr.pagados}/${pr.total} ${pr.unidad}`)}`,
      });
    };

    const _modalFechasPlazo = m => {
      const tc = cardMap[m.tarjetaId];
      const { primer, proximo, ultimo } = _fechasPlazo(m);
      const celda = d => d ? _pagoCellDePeriodo({ fechaPago: d }) : '—';
      const proximoHtml = m.liquidado
        ? `<span class="text-success">Completada${m.fechaLiquidacion ? ` el ${fmtDate(m.fechaLiquidacion)}` : ''}</span>`
        : proximo ? celda(proximo) : '<span class="text-muted">Sin pagos pendientes</span>';
      openModal({
        title: `${m.compra} — Fechas de pago`,
        body: !tc?.ciclo
          ? '<p class="text-muted mb-0">La tarjeta no tiene ciclo de facturación configurado.</p>'
          : `
            ${_filaDetalle('Primer Pago', celda(primer))}
            ${_filaDetalle('Próximo Pago', proximoHtml)}
            ${_filaDetalle('Último Pago', celda(ultimo))}
            ${m.diferido && !(pagosMap[m.id] || []).length ? '<p class="text-muted small mt-2 mb-0">Compra diferida sin pagos registrados todavía.</p>' : ''}`,
      });
    };

    /** Íconos de enlace de compra y de la promoción de bonificación, si los tiene. */
    const _enlacesHtml = item => [
      item.enlaceCompra
        ? `<a href="${item.enlaceCompra}" target="_blank" rel="noopener" class="ms-1 text-muted" title="Enlace de compra"><i class="bi bi-box-arrow-up-right" style="font-size:0.72rem"></i></a>`
        : '',
      _bonifInfo(item)?.enlace
        ? `<a href="${_bonifInfo(item).enlace}" target="_blank" rel="noopener" class="ms-1 text-success" title="Enlace de la bonificación"><i class="bi bi-gift" style="font-size:0.75rem"></i></a>`
        : '',
    ].join('');

    /** Dot con el color de la institución + nombre; abajo ···últimos 4 y D/F (digital/física). */
    const _tarjetaCell = (tc, item) => {
      const { l4, formato } = _numeroCargo(item, tc);
      const df = formato === 'digital' ? 'D' : formato === 'fisica' ? 'F' : '';
      return `<td style="white-space:nowrap">
        <span class="d-inline-block rounded-circle me-1" style="width:9px;height:9px;background:${tc?.inst?.color || '#607d8b'}" title="${tc?.inst?.nombre || 'Sin institución'}"></span>${tc?.nombre || '—'}${tc?.baja ? ' <small class="text-muted" title="Tarjeta dada de baja">(baja)</small>' : ''}
        ${l4 ? `<br><small class="text-muted" style="padding-left:14px">···${l4}${df ? ` <span class="badge bg-secondary-subtle text-secondary-emphasis" style="font-size:var(--fs-nano)" title="${formato === 'digital' ? 'Digital' : 'Física'}">${df}</span>` : ''}</small>` : ''}
      </td>`;
    };

    /**
     * Fila padre (amarilla, desplegable) de una compra diferida + sus pagos si está
     * desplegada — mismo aspecto y acciones que en De Contado / A Plazos. Con
     * `mesPago`, una de contado solo despliega los pagos que caen en ese ciclo
     * (igual que De Contado con "Fecha Pago").
     */
    /**
     * Saldo de una compra diferida que todavía no se registra en pagos. En A Plazos
     * es su `total` (se va reduciendo al registrar); en contado se calcula contra
     * el total original para no depender de que `total` esté al día.
     */
    const _pendienteDiferido = (it, tipo) => tipo === 'plazos'
      ? Number(it.total) || 0
      : (Number(it.totalDiferido || it.total) || 0) - (pagosMap[it.id] || []).reduce((s, p) => s + (Number(p.monto) || 0), 0);

    const _filasDiferidaMixta = (f, i, conFechaPago, mesPago) => {
      const it  = f.item;
      const tc  = cardMap[f.tarjetaId];
      const esPlazo = f.tipo === 'plazos';
      const todos = [...(pagosMap[it.id] || [])].sort((a, b) => (b.fecha || '').localeCompare(a.fecha || ''));
      const pagos = !esPlazo && mesPago && tc?.ciclo
        ? _getPagosEnCiclo(todos, tc, mesPago, festivosMX)
        : todos;
      const pend = _pendienteDiferido(it, f.tipo);
      const allRegistered = pend < 0.005;
      const expanded = expandedDiferidos.has(it.id);

      const parentRow = `<tr class="table-warning" style="cursor:pointer" data-toggle-mixta="${it.id}">
        <td>${TIPO_BADGE[f.tipo]}</td>
        <td>
          <span data-dif-icon class="me-1" style="font-size:0.8rem">${expanded ? '▼' : '▶'}</span>
          <span class="fw-500">${f.desc || '—'}</span>
          <span class="badge bg-warning text-dark ms-1" style="font-size:var(--fs-nano)">Diferido</span>
          ${_enlacesHtml(it)}
          <span style="font-size:0.7rem" class="${allRegistered ? 'text-success' : 'text-danger'}">${allRegistered ? '✓' : `○ ${currency(Math.max(0, pend))}`}</span>
          ${_creditoBadge(it.id, creditosMap)}
          ${esPlazo ? _progresoPlazoHtml(it) : ''}
        </td>
        ${_tarjetaCell(tc, it)}
        <td style="white-space:nowrap">${f.fecha ? fmtDate(f.fecha) : '—'}</td>
        ${conFechaPago ? _fechaPagoMixtaCell(f, i) : ''}
        ${_montoMixtaCell(f, i)}
        <td>
          <div class="d-flex gap-1">
            ${!allRegistered ? `<button class="btn-icon mx-add-pago" data-id="${it.id}" data-tipo="${f.tipo}" title="Registrar pago"><i class="bi bi-plus-circle"></i></button>` : ''}
            <button class="btn-icon mx-credito" data-id="${it.id}" data-tipo="${f.tipo}" title="Saldo a favor (cancelación, bonificación...)"><i class="bi bi-arrow-return-left"></i></button>
            <button class="btn-icon btn-edit-mixta" data-i="${i}" title="Editar"><i class="bi bi-pencil"></i></button>
          </div>
        </td>
      </tr>`;

      if (!expanded) return parentRow;

      const childRows = pagos.map(p => {
        const desc = `<td style="padding-left:28px;color:var(--text-muted);font-size:0.85rem">└ Pago ${fmtDate(p.fecha)}`;
        const fechaPagoTd = conFechaPago ? `<td style="white-space:nowrap">${_buildPagoCellHtml(tc, p.fecha)}</td>` : '';
        if (!esPlazo) {
          return `<tr data-pago-de="${it.id}" class="row-highlight">
            <td></td>${desc}</td><td></td>
            <td style="white-space:nowrap">${p.fecha ? fmtDate(p.fecha) : '—'}</td>${fechaPagoTd}
            <td class="text-end">${currency(p.monto)}</td>
            <td><div class="d-flex gap-1">
              <button class="btn-icon mx-edit-pago" data-id="${p.id}" title="Editar pago"><i class="bi bi-pencil"></i></button>
              <button class="btn-icon danger mx-del-pago" data-id="${p.id}" data-compra-id="${it.id}" data-tipo="contado" title="Eliminar pago"><i class="bi bi-trash3"></i></button>
            </div></td>
          </tr>`;
        }
        const mesesTotal = Number(it.mesesTotal) || 0;
        const pMens   = Number(p.mensualidad != null ? p.mensualidad : it.mensualidad) || 0;
        const pMesPag = Number(p.mesesPagados) || 0;
        const pRest   = p.restante != null ? Number(p.restante) : Math.max(0, Number(p.monto) - pMens * pMesPag);
        const pDone   = pRest <= 0 || pMesPag >= mesesTotal;
        const pPct    = Math.min(100, Math.round(pMesPag / (mesesTotal || 1) * 100));
        return `<tr data-pago-de="${it.id}" class="row-highlight">
          <td></td>${desc}
            <div class="d-flex align-items-center gap-2 mt-1">
              <div class="progress" style="width:90px;height:6px"><div class="progress-bar ${pDone ? 'bg-success' : 'bg-primary'}" style="width:${pPct}%"></div></div>
              <small style="white-space:nowrap">${pMesPag}/${mesesTotal} meses</small>
            </div>
          </td><td></td>
          <td style="white-space:nowrap">${p.fecha ? fmtDate(p.fecha) : '—'}</td>${fechaPagoTd}
          <td class="text-end">${currency(pMens)}<br><small class="${pDone ? 'text-success' : 'text-muted'}">${pDone ? '✓ Pagado' : `Restante ${currency(pRest)}`}</small></td>
          <td><div class="d-flex gap-1">
            <button class="btn-icon mx-edit-plan" data-id="${p.id}" title="Editar plan"><i class="bi bi-pencil"></i></button>
            ${!pDone ? `<button class="btn-icon mx-pagar-cuota" data-id="${p.id}" data-compra-id="${it.id}" title="Pagar cuota"><i class="bi bi-coin"></i></button>` : ''}
            <button class="btn-icon danger mx-del-pago" data-id="${p.id}" data-compra-id="${it.id}" data-tipo="plazos" title="Eliminar"><i class="bi bi-trash3"></i></button>
          </div></td>
        </tr>`;
      }).join('');

      return parentRow + childRows;
    };

    /**
     * Tabla mixta (contado, plazos y gastos) del buscador y de la pestaña Todas.
     * Cada fila: `{ tipo, item, desc, tarjetaId, fecha, total, pagoHtml?, totalNota? }`.
     * `conFechaPago` agrega la columna "Fecha Pago"; `mesPago` (Todas con "Fecha
     * Pago") limita los pagos desplegados de una diferida de contado a ese ciclo.
     * `orden` (`{ campo: 'fecha'|'pago', dir: 'asc'|'desc' }`) marca con flecha el
     * encabezado por el que está ordenada; ambos encabezados de fecha son clickeables.
     */
    const _tablaMixta = (filas, { conFechaPago = false, mesPago = null, orden = null } = {}) => {
      const thOrden = (campo, label) => {
        const activo = orden?.campo === campo;
        const icono  = activo ? (orden.dir === 'asc' ? 'bi-sort-up' : 'bi-sort-down') : 'bi-arrow-down-up text-muted';
        return `<th style="white-space:nowrap;cursor:pointer;user-select:none" data-orden="${campo}" title="Ordenar por ${label}">
          ${label}<i class="bi ${icono} ms-1" style="font-size:0.75rem"></i></th>`;
      };
      return `
      <div class="table-wrapper">
        <table class="table">
          <thead><tr>
            <th>Tipo</th><th>Descripción</th><th>Tarjeta</th>${thOrden('fecha', 'Fecha Compra/Cargo')}${conFechaPago ? thOrden('pago', 'Fecha Pago') : ''}<th class="text-end">Monto</th><th></th>
          </tr></thead>
          <tbody>
            ${filas.map((f, i) => {
              if (f.item.diferido && f.tipo !== 'gastos') return _filasDiferidaMixta(f, i, conFechaPago, mesPago);
              const tc = cardMap[f.tarjetaId];
              const extra = f.tipo === 'plazos' ? _progresoPlazoHtml(f.item)
                : f.tipo === 'gastos' && f.item.gastaFijoId ? `<small class="text-muted"><i class="bi bi-arrow-repeat me-1"></i>Gasto fijo</small>` : '';
              return `<tr>
                <td>${TIPO_BADGE[f.tipo]}</td>
                <td><div class="fw-500">${f.desc || '—'}${_enlacesHtml(f.item)}</div>${extra}</td>
                ${_tarjetaCell(tc, f.item)}
                <td style="white-space:nowrap">${f.fecha ? fmtDate(f.fecha) : '—'}</td>
                ${conFechaPago ? _fechaPagoMixtaCell(f, i) : ''}
                ${_montoMixtaCell(f, i)}
                <td><button class="btn-icon btn-edit-mixta" data-i="${i}" title="Editar"><i class="bi bi-pencil"></i></button></td>
              </tr>`;
            }).join('')}
          </tbody>
        </table>
      </div>`;
    };

    /**
     * Eventos de `_tablaMixta`. El lápiz abre el modal de edición de su tipo y al
     * guardar recarga en `tabAlGuardar` (o en la pestaña del tipo). Desplegar una
     * diferida y las acciones sobre sus pagos vuelven a pintar con `rerender`
     * conservando el scroll.
     */
    const _ligarTablaMixta = (content, filas, rerender, tabAlGuardar = null) => {
      const _compra = (tipo, id) => (tipo === 'plazos' ? msiItems : contadoItems).find(x => x.id === id);
      const _col    = tipo => tipo === 'plazos' ? 'msi' : 'contado';
      const _pago   = id => pagosDiferidos.find(x => x.id === id);
      const _refrescar = () => {
        const y = window.scrollY;
        _rebuildPagosMap();
        rerender();
        window.scrollTo(0, y);
      };
      const _on = (sel, fn) => content.querySelectorAll(sel).forEach(btn =>
        btn.addEventListener('click', e => { e.stopPropagation(); fn(btn); }));

      _on('.btn-edit-mixta', btn => {
        const { tipo, item } = filas[Number(btn.dataset.i)];
        const onSaved = () => _recargarConScroll(tabAlGuardar || tipo);
        if (tipo === 'contado')     showModalContado(item, instituciones, tarjetas, pagosDiferidos, onSaved);
        else if (tipo === 'plazos') showModalMsi(item, instituciones, tarjetas, pagosDiferidos, onSaved);
        else                        showModalNuevoGasto(item, instituciones, tarjetas, onSaved);
      });

      // Celdas Monto / Fecha Pago de compras a plazos: abren su detalle (salvo que
      // se haga click en un enlace, como el de la bonificación).
      [['.mx-montos', _modalMontosPlazo], ['.mx-fechas', _modalFechasPlazo]].forEach(([sel, abrir]) =>
        content.querySelectorAll(sel).forEach(td =>
          td.addEventListener('click', e => {
            if (e.target.closest('a')) return;
            e.stopPropagation();
            abrir(filas[Number(td.dataset.i)].item);
          })));

      content.querySelectorAll('[data-toggle-mixta]').forEach(row =>
        row.addEventListener('click', e => {
          if (e.target.closest('a,button')) return;
          const id = row.dataset.toggleMixta;
          if (expandedDiferidos.has(id)) expandedDiferidos.delete(id);
          else expandedDiferidos.add(id);
          _refrescar();
        }));

      _on('.mx-add-pago', btn => {
        const compra = _compra(btn.dataset.tipo, btn.dataset.id);
        if (!compra) return;
        _showModalPagoDiferido(null, compra, _col(btn.dataset.tipo), pagosDiferidos, () => {
          expandedDiferidos.add(compra.id);
          _refrescar();
        });
      });

      _on('.mx-credito', btn => {
        const compra = _compra(btn.dataset.tipo, btn.dataset.id);
        if (!compra) return;
        _showModalCredito(compra, _col(btn.dataset.tipo), creditosTarjeta, () => {
          _rebuildCreditosMap();
          _refrescar();
        });
      });

      _on('.mx-edit-pago', btn => {
        const pago = _pago(btn.dataset.id);
        if (!pago) return;
        _showModalPagoDiferido(pago, _compra('contado', pago.compraId), 'contado', pagosDiferidos, _refrescar);
      });

      _on('.mx-edit-plan', btn => {
        const pago = _pago(btn.dataset.id);
        if (!pago) return;
        _showModalEditPagoPlan(pago, _compra('plazos', pago.compraId), pagosDiferidos, _refrescar);
      });

      _on('.mx-pagar-cuota', async btn => {
        const pago   = _pago(btn.dataset.id);
        const compra = _compra('plazos', btn.dataset.compraId);
        if (!pago || !compra) return;
        await _pagarCuotaDiferido(pago, compra);
        _refrescar();
      });

      _on('.mx-del-pago', async btn => {
        if (!confirm('¿Eliminar este pago?')) return;
        const tipo = btn.dataset.tipo;
        await _eliminarPagoDiferido(btn.dataset.id, _compra(tipo, btn.dataset.compraId), _col(tipo));
        _refrescar();
      });
    };

    // ── Todas ───────────────────────────────────────────────────────────────────
    // De Contado + A Plazos + Gastos aplicados de un mes, con los mismos filtros
    // de mes que cada pestaña. En "Fecha Pago" una compra a plazos aparece en
    // cada mes en que le toca una mensualidad (y su importe es la mensualidad);
    // en "Fecha Compra" solo en el mes en que se compró, con su total.

    /**
     * Partes de una compra a plazos que tienen cuota en `mes` (por fecha de pago):
     * `propia` si la compra (o, en una diferida, su saldo aún sin registrar) tiene
     * cuota ahí, y `pagos`, los pagos diferidos con cuota ahí. Cada pago de una
     * diferida lleva su propio plan desde su fecha (mismo criterio que Impacto), así
     * que una diferida ya registrada por completo solo aparece por sus pagos.
     */
    const _partesPlazoEnMes = (m, mes) => {
      const tc = cardMap[m.tarjetaId];
      if (!tc?.ciclo) return { propia: false, pagos: [] };
      // getPlazosMes descarta las liquidadas; aquí se quieren también en los
      // meses anteriores a su liquidación, para que el historial cuadre.
      if (m.liquidado && (!m.fechaLiquidacion || m.fechaLiquidacion.slice(0, 7) < mes)) return { propia: false, pagos: [] };
      const propia = getPlazosMes([{ ...m, liquidado: false }], m.tarjetaId, tc.ciclo, mes, festivosMX).length > 0;
      const pagos = m.diferido
        ? getPagosDiferidosMes(pagosMap[m.id] || [], m.tarjetaId, tc.ciclo, mes, festivosMX, { [m.id]: m })
        : [];
      return { propia, pagos };
    };

    const _plazoEnMes = (m, tipo, mes) => {
      if (tipo === 'compra') return (m.fechaCompra || '').slice(0, 7) === mes;
      const { propia, pagos } = _partesPlazoEnMes(m, mes);
      return propia || pagos.length > 0;
    };

    const _mensPago = (p, m) => Number(p.mensualidad ?? m.mensualidad ?? p.monto) || 0;

    /**
     * Mensualidad de una compra a plazos. Con `mes`, solo lo que se cobra ese mes:
     * en una diferida, las cuotas de los pagos que caen ahí más la parte del saldo
     * sin registrar (como en Impacto). Sin `mes`, la de todos sus pagos.
     */
    const _mensualidadPlazo = (m, mes = null) => {
      if (!m.diferido) return Number(m.mensualidad) || 0;
      if (!mes) return (pagosMap[m.id] || []).reduce((s, p) => s + _mensPago(p, m), 0);
      const { propia, pagos } = _partesPlazoEnMes(m, mes);
      const pendiente = propia ? (Number(m.total) || 0) / Math.max(1, Number(m.mesesTotal) || 1) : 0;
      return Math.round((pagos.reduce((s, p) => s + _mensPago(p, m), 0) + pendiente) * 100) / 100;
    };

    /**
     * Fecha (ISO) en que se paga un cargo hecho en `fechaISO`: la nómina anterior
     * al pago del ciclo que lo contiene (lo mismo que ubica el mes en "Pago"). Sin
     * ciclo (débito), la fecha misma. Solo se usa para ordenar.
     */
    const _fechaPagoISO = (tc, fechaISO) => {
      if (!fechaISO) return '';
      if (!tc?.ciclo) return String(fechaISO).slice(0, 10);
      const dt = new Date(String(fechaISO).includes('T') ? fechaISO : fechaISO + 'T12:00:00');
      let p = calcularMes(tc.ciclo, dt.getFullYear(), dt.getMonth(), festivosMX);
      if (p.fechaCorte < dt) { const nx = new Date(dt.getFullYear(), dt.getMonth() + 1, 1); p = calcularMes(tc.ciclo, nx.getFullYear(), nx.getMonth(), festivosMX); }
      if (!p.fechaPago) return String(fechaISO).slice(0, 10);
      return toISODate(anteriorNomina(p.fechaPago, festivosMX) || p.fechaPago);
    };

    /** Botón on/off solo con ícono (relleno = activo); `titulo` explica el filtro al pasar el mouse. */
    const _botonOnOff = (id, activo, icono, titulo) => `
      <button type="button" class="btn btn-sm ${activo ? 'btn-primary' : 'btn-outline-secondary'}" id="${id}"
              aria-pressed="${activo}" aria-label="${titulo}" title="${titulo}${activo ? ' (activo)' : ''}">
        <i class="bi ${icono}"></i>
      </button>`;

    const renderTodas = () => {
      const tipo   = filtroTodasTipo;
      const mes    = filtroTodasMes;
      // "Todos los meses": sin filtro de mes, contado diferido con todos sus pagos (no
      // solo los de un ciclo) y orden descendente por la fecha del toggle. A plazos
      // siempre sigue al toggle: mensualidad en Pago, total en Compra.
      const sinMes = filtroTodasSinMes;
      const porMesPago = !sinMes && tipo === 'pago';
      const _pagoCell = (tc, fechaISO) => tc?.ciclo ? _buildPagoCellHtml(tc, fechaISO) : (fechaISO ? fmtDate(fechaISO) : '—');

      // Al escribir en el buscador se vuelve a pintar toda la pestaña: se recuerda
      // el foco y el cursor para devolvérselos al input nuevo.
      const buscarActivo = document.activeElement?.id === 'todas-buscar';
      const cursor = buscarActivo ? document.activeElement.selectionStart : null;

      const filasMes = [
        ...contadoItems.filter(c => sinMes || _contadoEnMes(c, tipo, mes)).map(c => {
          const tc = cardMap[c.tarjetaId];
          const pagos = c.diferido
            ? (porMesPago ? _getPagosEnCiclo(pagosMap[c.id], tc, mes, festivosMX) : [...(pagosMap[c.id] || [])])
                .sort((a, b) => (b.fecha || '').localeCompare(a.fecha || ''))
            : [];
          const fechaAncla = pagos.length ? pagos[0].fecha : (c.fechaEfectiva || c.fechaCompra);
          return {
            tipo: 'contado', item: c, desc: c.compra, tarjetaId: c.tarjetaId, fecha: c.fechaCompra,
            total: _contadoVal(c, porMesPago ? 'pago' : 'compra', mes),
            montoEsTotal: !c.diferido,
            totalNota: c.diferido ? 'Pagos diferidos' : '',
            pagoHtml: _pagoCell(tc, fechaAncla),
            fechaPagoOrden: _fechaPagoISO(tc, fechaAncla),
          };
        }),
        ...msiItems.filter(m => sinMes || _plazoEnMes(m, tipo, mes)).map(m => {
          const tc = cardMap[m.tarjetaId];
          const ciclo = porMesPago && tc?.ciclo ? calcularCicloParaMes(tc.ciclo, mes, festivosMX) : null;
          return {
            tipo: 'plazos', item: m, desc: m.compra, tarjetaId: m.tarjetaId, fecha: m.fechaCompra,
            // Toggle en Pago → mensualidad; en Compra → total de la compra (con o sin mes).
            total: tipo === 'pago' ? _mensualidadPlazo(m, porMesPago ? mes : null) : Number(m.diferido ? (m.totalDiferido || m.total) : m.total) || 0,
            montoEsTotal: tipo !== 'pago',
            totalNota: tipo === 'pago' ? 'Mensualidad' : 'Total de la compra',
            pagoHtml: ciclo ? _pagoCellDePeriodo(ciclo) : _pagoCell(tc, m.fechaEfectiva || m.fechaCompra),
            fechaPagoOrden: ciclo?.fechaPago
              ? toISODate(anteriorNomina(ciclo.fechaPago, festivosMX) || ciclo.fechaPago)
              : _fechaPagoISO(tc, m.fechaEfectiva || m.fechaCompra),
          };
        }),
        ...gastosItems.filter(g => g.estado === 'registrado' && (sinMes || _gastoEnMes(g, tipo, mes))).map(g => ({
          tipo: 'gastos', item: g, desc: g.nombre, tarjetaId: g.tarjetaId, fecha: g.fechaPago,
          total: Number(g.importe) || 0,
          montoEsTotal: true,
          pagoHtml: _pagoCell(cardMap[g.tarjetaId], g.fechaPago),
          fechaPagoOrden: _fechaPagoISO(cardMap[g.tarjetaId], g.fechaPago),
        })),
      ];

      // Filtros de tipo, institución y búsqueda (cada palabra debe aparecer en la
      // descripción, tarjeta, institución, últimos 4 dígitos de la tarjeta del
      // cargo, fecha o importe).
      const terminos = _norm(busquedaActual).split(/\s+/).filter(Boolean);
      const filas = filasMes.filter(f => {
        const tc = cardMap[f.tarjetaId];
        if (filtroTodasTipoReg === 'diferidos') {
          if (f.tipo === 'gastos' || !f.item.diferido) return false;
          if (filtroTodasSoloPendDif && _pendienteDiferido(f.item, f.tipo) < 0.005) return false;
        } else if (filtroTodasTipoReg === 'bonificacion') {
          const bi = _bonifInfo(f.item);
          if (!bi) return false;
          if (filtroTodasSoloBonifPend && bi.aplicada) return false;
        } else if (filtroTodasTipoReg && f.tipo !== filtroTodasTipoReg) return false;
        if (filtroTodasInst && (tc?.institucionId || '__sin_inst__') !== filtroTodasInst) return false;
        if (!terminos.length) return true;
        const texto = _norm([f.desc, tc?.nombre, tc?.inst?.nombre, _numeroCargo(f.item, tc).l4,
          f.fecha, fmtDate(f.fecha), f.total, currency(f.total)].join(' '));
        return terminos.every(t => texto.includes(t));
      });
      const hayFiltros = !!(filtroTodasTipoReg || filtroTodasInst || terminos.length);

      const instOpciones = instituciones
        .filter(i => tarjetas.some(t => t.institucionId === i.id))
        .sort((a, b) => (a.nombre || '').localeCompare(b.nombre || '', 'es'));

      // Orden: el que eligió el usuario en los encabezados; si no, el de siempre —
      // por mes, fecha de compra ascendente; con "Todos los meses", descendente por
      // la fecha del toggle. Empates: fecha de compra descendente.
      const orden = ordenTodas || (sinMes
        ? { campo: tipo === 'pago' ? 'pago' : 'fecha', dir: 'desc' }
        : { campo: 'fecha', dir: 'asc' });
      const _clave = f => (orden.campo === 'pago' ? f.fechaPagoOrden : f.fecha) || '';
      const signo  = orden.dir === 'asc' ? 1 : -1;
      filas.sort((a, b) => signo * _clave(a).localeCompare(_clave(b)) || (b.fecha || '').localeCompare(a.fecha || ''));

      const totalPor = t => filas.filter(f => f.tipo === t).reduce((s, f) => s + f.total, 0);
      const total = filas.reduce((s, f) => s + f.total, 0);

      const subtitle = document.getElementById('compras-subtitle');
      if (subtitle) subtitle.textContent = `${filas.length} registro${filas.length !== 1 ? 's' : ''} · ${sinMes ? 'Todos los meses' : _labelMes(mes)}`;

      const content = document.getElementById('compras-tab-content');
      content.innerHTML = `
        <div class="filter-bar todas-filtros">
          <div class="tf-mes d-flex align-items-center gap-1 rounded px-1"
               style="border:1px solid ${sinMes ? 'var(--bs-primary)' : 'transparent'};background:${sinMes ? 'var(--bs-primary-bg-subtle)' : 'transparent'}">
            <button class="btn-icon${sinMes ? ' opacity-25' : ''}" id="todas-mes-prev" ${sinMes ? 'disabled' : ''}><i class="bi bi-chevron-left"></i></button>
            <span class="fw-500 py-1" id="todas-mes-label" role="button" aria-pressed="${sinMes}"
                  title="${sinMes ? 'Click para volver a filtrar por mes' : 'Click para ver todos los meses'}"
                  style="min-width:130px;text-align:center;text-transform:capitalize;user-select:none">
              ${sinMes ? '<i class="bi bi-calendar-range me-1"></i>Todos los meses' : _labelMes(mes)}
            </span>
            <button class="btn-icon${sinMes ? ' opacity-25' : ''}" id="todas-mes-next" ${sinMes ? 'disabled' : ''}><i class="bi bi-chevron-right"></i></button>
          </div>
          <div class="tf-fecha btn-group btn-group-sm" role="group" title="Filtrar y ordenar por fecha de compra o fecha de pago">
            <button type="button" class="btn ${tipo === 'compra' ? 'btn-primary' : 'btn-outline-secondary'}" data-ttipo="compra" aria-pressed="${tipo === 'compra'}">Compra</button>
            <button type="button" class="btn ${tipo === 'pago'   ? 'btn-primary' : 'btn-outline-secondary'}" data-ttipo="pago"   aria-pressed="${tipo === 'pago'}">Pago</button>
          </div>
          <div class="tf-buscar input-group input-group-sm">
            <span class="input-group-text"><i class="bi bi-search"></i></span>
            <input type="search" class="form-control" id="todas-buscar" placeholder="Buscar compras y gastos…" value="${busquedaActual.replace(/"/g, '&quot;')}" autocomplete="off">
          </div>
          <div class="tf-tipo d-flex gap-2">
          <select class="form-select form-select-sm" id="todas-filtro-tipo">
            <option value="">Todos los tipos</option>
            <option value="contado" ${filtroTodasTipoReg === 'contado' ? 'selected' : ''}>De Contado</option>
            <option value="plazos"  ${filtroTodasTipoReg === 'plazos'  ? 'selected' : ''}>A Plazos</option>
            <option value="gastos"  ${filtroTodasTipoReg === 'gastos'  ? 'selected' : ''}>Gastos</option>
            <option value="diferidos" ${filtroTodasTipoReg === 'diferidos' ? 'selected' : ''}>Diferidos</option>
            <option value="bonificacion" ${filtroTodasTipoReg === 'bonificacion' ? 'selected' : ''}>Con Bonificación</option>
          </select>
          ${filtroTodasTipoReg === 'diferidos'
            ? _botonOnOff('todas-solo-pend-dif', filtroTodasSoloPendDif, 'bi-hourglass-split', 'Solo con saldo pendiente de registrar')
            : ''}
          ${filtroTodasTipoReg === 'bonificacion'
            ? _botonOnOff('todas-solo-bonif-pend', filtroTodasSoloBonifPend, 'bi-patch-question', 'Solo sin aplicación de bonificación confirmada')
            : ''}
          </div>
          <select class="tf-inst form-select form-select-sm" id="todas-filtro-inst">
            <option value="">Todas las instituciones</option>
            ${instOpciones.map(i => `<option value="${i.id}" ${filtroTodasInst === i.id ? 'selected' : ''}>${i.nombre}</option>`).join('')}
            <option value="__sin_inst__" ${filtroTodasInst === '__sin_inst__' ? 'selected' : ''}>Sin institución</option>
          </select>
          <button type="button" class="tf-limpiar btn btn-sm btn-outline-secondary" id="todas-limpiar"
                  ${_hayFiltrosTodas() ? '' : 'disabled'} title="Limpiar filtros" aria-label="Limpiar filtros">
            <i class="bi bi-eraser"></i>
          </button>
        </div>
        <div class="row g-3 mb-4">
          <div class="col-6">
            <div class="metric-card h-100">
              <div class="metric-icon tint-success"><i class="bi bi-cash-stack"></i></div>
              <div class="metric-info">
                <div class="metric-value">${currency(total)}</div>
                <div class="metric-label">${sinMes ? 'Total de todos los meses' : 'Total del período'}</div>
                <div class="metric-sub">Contado ${currency(totalPor('contado'))} · Plazos ${currency(totalPor('plazos'))} · Gastos ${currency(totalPor('gastos'))}</div>
              </div>
            </div>
          </div>
          <div class="col-6">
            <div class="metric-card h-100">
              <div class="metric-icon tint-purple"><i class="bi bi-receipt"></i></div>
              <div class="metric-info">
                <div class="metric-value">${filas.length}</div>
                <div class="metric-label">Registros</div>
              </div>
            </div>
          </div>
        </div>
        ${filas.length === 0
          ? `<div class="empty-state"><i class="bi bi-${hayFiltros ? 'search' : 'bag'}"></i><p>${hayFiltros ? 'Sin resultados con estos filtros' : 'Sin compras ni gastos para este período'}</p></div>`
          : _tablaMixta(filas, { conFechaPago: true, mesPago: porMesPago ? mes : null, orden })}`;

      // Click en un encabezado de fecha: si ya ordena por esa columna invierte la
      // dirección; si no, ordena por ella descendente (lo más reciente arriba).
      content.querySelectorAll('[data-orden]').forEach(th =>
        th.addEventListener('click', () => {
          const campo = th.dataset.orden;
          ordenTodas = { campo, dir: orden.campo === campo && orden.dir === 'desc' ? 'asc' : 'desc' };
          renderTodas();
        }));

      // Cambiar el toggle, el mes o "Todos los meses" descarta el orden elegido en
      // los encabezados y vuelve al orden por defecto. El buscador y los filtros de
      // tipo e institución solo acotan lo mostrado: conservan el orden.
      const _refiltrar = () => { ordenTodas = null; renderTodas(); };

      content.querySelector('#todas-mes-prev').addEventListener('click', () => { filtroTodasMes = _mesAnterior(filtroTodasMes); _refiltrar(); });
      content.querySelector('#todas-mes-next').addEventListener('click', () => { filtroTodasMes = _mesSiguiente(filtroTodasMes); _refiltrar(); });
      content.querySelectorAll('[data-ttipo]').forEach(el =>
        el.addEventListener('click', () => {
          if (filtroTodasTipo === el.dataset.ttipo) return;
          filtroTodasTipo = el.dataset.ttipo;
          _refiltrar();
        }));
      // El nombre del mes (no las flechas) prende/apaga "Todos los meses".
      content.querySelector('#todas-mes-label').addEventListener('click', () => {
        filtroTodasSinMes = !filtroTodasSinMes;
        _refiltrar();
      });
      const inputBuscar = content.querySelector('#todas-buscar');
      inputBuscar.addEventListener('input', e => { busquedaActual = e.target.value; renderTodas(); });
      if (buscarActivo) {
        inputBuscar.focus();
        inputBuscar.setSelectionRange(cursor, cursor);
      }
      content.querySelector('#todas-filtro-tipo').addEventListener('change', e => { filtroTodasTipoReg = e.target.value; renderTodas(); });
      content.querySelector('#todas-filtro-inst').addEventListener('change', e => { filtroTodasInst = e.target.value; renderTodas(); });
      content.querySelector('#todas-limpiar').addEventListener('click', () => { _resetFiltrosTodas(); renderTodas(); });
      content.querySelector('#todas-solo-pend-dif')?.addEventListener('click', () => { filtroTodasSoloPendDif = !filtroTodasSoloPendDif; renderTodas(); });
      content.querySelector('#todas-solo-bonif-pend')?.addEventListener('click', () => { filtroTodasSoloBonifPend = !filtroTodasSoloBonifPend; renderTodas(); });
      _ligarTablaMixta(content, filas, renderTodas, 'todas');
    };

    document.getElementById('btn-nueva-compra').addEventListener('click', () => {
      if (tabActivo === 'contado' || tabActivo === 'todas')
        showModalContado(null, instituciones, tarjetas, pagosDiferidos, () => _recargarConScroll(tabActivo));
      else if (tabActivo === 'plazos')
        showModalMsi(null, instituciones, tarjetas, pagosDiferidos, () => renderView(container, 'plazos'));
      else
        showModalNuevoGasto(null, instituciones, tarjetas, () => renderView(container, 'gastos'));
    });

    // ── Gastos ──────────────────────────────────────────────────────────────────

    const renderGastos = () => {
      const now       = new Date();
      const mesActual = toISODate(now).slice(0, 7);
      const hoy       = toISODate(now);

      // Gastos fijos del mes que todavía no se aplican — 'pendiente' (antes de
      // su fecha) o 'porConfirmar' (ya disponible; es el mismo
      // `estado: 'pendiente'` de Firestore de siempre, solo con otra etiqueta).
      const gastosFijosPendientes = getGastosFijosPendientes(gastosFijosItems, gastosItems, mesActual, festivosMX, hoy);
      const porConfirmar = gastosFijosPendientes.filter(g => g.estatus === 'porConfirmar');
      // Para los botones Confirmar/Descartar de la lista y de la tabla —
      // algunas filas todavía no tienen doc en Firestore (`id: null`).
      const gastosFijosPendientesPorId = new Map(gastosFijosPendientes.map(g => [g.gastaFijoId, g]));

      const registrados = [...gastosItems]
        .filter(g => g.estado === 'registrado'
          && _gastoEnMes(g, filtroGastosTipo === 'gasto' ? 'compra' : 'pago', filtroGastosMes))
        .sort((a, b) => (a.fechaPago || '').localeCompare(b.fechaPago || ''));

      const totalRegistrado = registrados.reduce((s, g) => s + (Number(g.importe) || 0), 0);

      const subtitle = document.getElementById('compras-subtitle');
      if (subtitle) subtitle.textContent = `Gastos · ${_labelMes(filtroGastosMes)}`;

      const lastFourOf = (g, tc) => g.numeroTarjeta
        ? String(g.numeroTarjeta).replace(/\s/g, '').slice(-4)
        : (() => {
            const nums = Array.isArray(tc?.numeros) ? tc.numeros : [];
            const n = numeroPorDefecto(nums);
            return n ? String(n.numero).replace(/\s/g, '').slice(-4) : '';
          })();

      const filaListaGasto = (g, { vencido }) => {
        const tc = cardMap[g.tarjetaId];
        const lf = lastFourOf(g, tc);
        return `
          <div class="list-group-item gasto-pend d-flex align-items-center gap-3 py-2">
            <div class="gasto-pend-info flex-grow-1">
              <div class="fw-500">${g.nombre}</div>
              <small class="text-muted">${tc?.nombre || '—'}${lf ? ' ···' + lf : ''} · ${FORMA_PAGO[g.formaPago] || '—'}</small>
            </div>
            <div class="gasto-pend-cobro text-center" style="min-width:76px">
              <div class="gasto-pend-cobro-lbl" style="font-size:0.7rem;text-transform:uppercase;letter-spacing:.04em;color:var(--text-faint)">Cobro</div>
              <div class="${vencido ? 'text-danger fw-bold' : 'text-muted'}" style="font-size:0.82rem">${fmtDate(g.fechaPago)}</div>
            </div>
            <div class="gasto-pend-importe fw-bold text-end" style="min-width:80px">${currency(g.importe)}</div>
            <div class="gasto-pend-acciones d-flex gap-1">
              <button class="btn btn-sm btn-outline-primary btn-confirmar-gasto" data-gasta-fijo-id="${g.gastaFijoId}" style="white-space:nowrap">
                <i class="bi bi-check-lg me-1"></i>Confirmar
              </button>
              <button class="btn-icon btn-descartar-gasto" data-gasta-fijo-id="${g.gastaFijoId}" title="Descartar este mes">
                <i class="bi bi-x-lg"></i>
              </button>
            </div>
          </div>`;
      };

      document.getElementById('compras-tab-content').innerHTML = `
        <div class="filter-bar d-flex align-items-center justify-content-between flex-wrap gap-2 mb-3">
          <div class="d-flex align-items-center gap-1">
            <button class="btn-icon" id="gastos-mes-prev"><i class="bi bi-chevron-left"></i></button>
            <span class="fw-500" style="min-width:130px;text-align:center;text-transform:capitalize">${_labelMes(filtroGastosMes)}</span>
            <button class="btn-icon" id="gastos-mes-next"><i class="bi bi-chevron-right"></i></button>
          </div>
          <div class="filter-chips">
            <button class="filter-chip ${filtroGastosTipo === 'gasto' ? 'active' : ''}" data-gtipo="gasto">Fecha Gasto</button>
            <button class="filter-chip ${filtroGastosTipo === 'pago'  ? 'active' : ''}" data-gtipo="pago">Fecha Pago</button>
          </div>
        </div>
        <div class="row g-3 mb-4">
          <div class="col-6">
            <div class="metric-card">
              <div class="metric-icon tint-warn">
                <i class="bi bi-cash"></i>
              </div>
              <div class="metric-info">
                <div class="metric-value">${currency(totalRegistrado)}</div>
                <div class="metric-label">Total del período</div>
              </div>
            </div>
          </div>
          <div class="col-6">
            <div class="metric-card">
              <div class="metric-icon tint-indigo">
                <i class="bi bi-list-check"></i>
              </div>
              <div class="metric-info">
                <div class="metric-value">${registrados.length}</div>
                <div class="metric-label">Gastos aplicados</div>
              </div>
            </div>
          </div>
        </div>

        ${porConfirmar.length > 0 ? `
        <p class="text-muted fw-semibold mb-2" style="font-size:0.78rem;text-transform:uppercase;letter-spacing:.05em">
          <i class="bi bi-hourglass-split me-1 text-warning"></i>Gastos Fijos — Por confirmar
        </p>
        <div class="list-group mb-4">
          ${porConfirmar.map(g => filaListaGasto(g, { vencido: g.fechaPago <= hoy })).join('')}
        </div>` : ''}

        <p class="text-muted fw-semibold mb-2" style="font-size:0.78rem;text-transform:uppercase;letter-spacing:.05em">
          <i class="bi bi-receipt me-1"></i>Gastos
        </p>
        ${(() => {
          // Solo en el mes actual tiene sentido mezclar lo aplicado con lo
          // pendiente/por confirmar — al navegar a otro mes, la tabla vuelve a
          // ser exactamente lo que ya se aplicó ese mes, como siempre.
          const filas = filtroGastosMes === mesActual
            ? [...gastosFijosPendientes, ...registrados.map(g => ({ ...g, estatus: 'aplicado' }))]
                .sort((a, b) => (a.fechaPago || '').localeCompare(b.fechaPago || ''))
            : registrados.map(g => ({ ...g, estatus: 'aplicado' }));

          if (filas.length === 0) {
            return `<div class="empty-state"><i class="bi bi-cash-stack"></i><p>Sin gastos este mes</p></div>`;
          }
          return `<div class="table-wrapper">
              <table class="table">
                <thead><tr>
                  <th>Nombre</th><th>Tarjeta</th><th>Forma de Pago</th><th>Estatus</th>
                  <th>Fecha Gasto</th><th>Fecha Pago</th><th class="text-end">Importe</th><th></th>
                </tr></thead>
                <tbody>
                  ${filas.map(g => {
                    const tc = cardMap[g.tarjetaId];
                    const lf = lastFourOf(g, tc);
                    const aplicado = g.estatus === 'aplicado';

                    let fechaPagoCell = g.fechaPago ? fmtDate(g.fechaPago) : '—';
                    if (aplicado && tc?.tipo === 'credito' && tc?.ciclo && g.fechaPago) {
                      const base = new Date(String(g.fechaPago).includes('T') ? g.fechaPago : g.fechaPago + 'T12:00:00');
                      let yr = base.getFullYear(), mo = base.getMonth();
                      let p = calcularMes(tc.ciclo, yr, mo, festivosMX);
                      if (p.fechaCorte < base) {
                        const next = new Date(yr, mo + 1, 1);
                        p = calcularMes(tc.ciclo, next.getFullYear(), next.getMonth(), festivosMX);
                      }
                      if (p.fechaPago) {
                        const nom = anteriorNomina(p.fechaPago, festivosMX);
                        fechaPagoCell = `
                          ${nom ? `<span style="color:var(--bs-primary);font-weight:600"><i class="bi bi-wallet2 me-1"></i>${fmtDate(toISODate(nom))}</span><br>` : ''}
                          <small class="text-muted"><i class="bi bi-credit-card me-1" style="font-size:0.7rem"></i>${fmtDate(toISODate(p.fechaPago))}</small>`;
                      }
                    }

                    const acciones = aplicado
                      ? `<button class="btn-icon btn-edit-gasto" data-id="${g.id}"><i class="bi bi-pencil"></i></button>
                         <button class="btn-icon danger btn-del-gasto" data-id="${g.id}"><i class="bi bi-trash3"></i></button>`
                      : `<button class="btn-icon btn-confirmar-gasto" data-gasta-fijo-id="${g.gastaFijoId}" title="Confirmar"><i class="bi bi-check-lg"></i></button>
                         <button class="btn-icon btn-descartar-gasto" data-gasta-fijo-id="${g.gastaFijoId}" title="Descartar este mes"><i class="bi bi-x-lg"></i></button>`;

                    return `<tr>
                      <td>
                        <div class="fw-500">${g.nombre}</div>
                        ${g.gastaFijoId ? `<small class="text-muted"><i class="bi bi-arrow-repeat me-1"></i>Gasto fijo</small>` : ''}
                      </td>
                      <td style="white-space:nowrap">${tc?.nombre || '—'}${lf ? ' ···' + lf : ''}</td>
                      <td>${FORMA_PAGO[g.formaPago] || '—'}</td>
                      <td><span class="badge ${ESTATUS_GASTO_CLS[g.estatus] || 'bg-secondary-subtle text-secondary'}">${ESTATUS_GASTO_LABEL[g.estatus] || g.estatus}</span></td>
                      <td style="white-space:nowrap">${g.fechaPago ? fmtDate(g.fechaPago) : '—'}</td>
                      <td style="white-space:nowrap">${fechaPagoCell}</td>
                      <td class="text-end fw-bold">${currency(g.importe)}</td>
                      <td><div class="d-flex gap-1">${acciones}</div></td>
                    </tr>`;
                  }).join('')}
                </tbody>
              </table>
            </div>`;
        })()}`;

      const content = document.getElementById('compras-tab-content');

      content.querySelector('#gastos-mes-prev')?.addEventListener('click', () => { filtroGastosMes = _mesAnterior(filtroGastosMes); renderGastos(); });
      content.querySelector('#gastos-mes-next')?.addEventListener('click', () => { filtroGastosMes = _mesSiguiente(filtroGastosMes); renderGastos(); });
      content.querySelectorAll('[data-gtipo]').forEach(btn =>
        btn.addEventListener('click', () => { filtroGastosTipo = btn.dataset.gtipo; renderGastos(); }));

      content.querySelectorAll('.btn-confirmar-gasto').forEach(btn =>
        btn.addEventListener('click', () => {
          const g = gastosFijosPendientesPorId.get(btn.dataset.gastaFijoId);
          if (!g) return;
          showModalConfirmarGasto(g, instituciones, tarjetas, () => renderView(container, 'gastos'));
        }));

      content.querySelectorAll('.btn-descartar-gasto').forEach(btn =>
        btn.addEventListener('click', async () => {
          const g = gastosFijosPendientesPorId.get(btn.dataset.gastaFijoId);
          if (!g) return;
          if (g.id) {
            await update('gastos', g.id, { estado: 'descartado' });
            Object.assign(gastosItems.find(x => x.id === g.id) || {}, { estado: 'descartado' });
          } else {
            const id = await create('gastos', {
              tipo: 'gastaFijo', estado: 'descartado', mes: g.mes,
              gastaFijoId: g.gastaFijoId, nombre: g.nombre,
              tarjetaId: g.tarjetaId || '',
              ...(g.numeroTarjeta ? { numeroTarjeta: g.numeroTarjeta } : {}),
              formaPago: g.formaPago || '', fechaPago: g.fechaPago, importe: g.importe,
            });
            gastosItems.push({ id, tipo: 'gastaFijo', estado: 'descartado', mes: g.mes, gastaFijoId: g.gastaFijoId, nombre: g.nombre, tarjetaId: g.tarjetaId || '', formaPago: g.formaPago || '', fechaPago: g.fechaPago, importe: g.importe });
          }
          renderGastos();
        }));

      content.querySelectorAll('.btn-edit-gasto').forEach(btn =>
        btn.addEventListener('click', () => {
          const g = gastosItems.find(x => x.id === btn.dataset.id);
          showModalNuevoGasto(g, instituciones, tarjetas, () => renderView(container, 'gastos'));
        }));

      content.querySelectorAll('.btn-del-gasto').forEach(btn =>
        btn.addEventListener('click', async () => {
          const g = gastosItems.find(x => x.id === btn.dataset.id);
          if (!g || !confirmDelete(g.nombre)) return;
          await remove('gastos', g.id);
          gastosItems.splice(gastosItems.findIndex(x => x.id === g.id), 1);
          toast('Gasto eliminado');
          renderGastos();
        }));
    };

    renderTab(tabActivo);
  } catch (e) {
    container.innerHTML = `<div class="alert alert-danger">Error: ${e.message}</div>`;
  }
}

// ── CSV download ────────────────────────────────────────────────────────────────

// sections: Array<{ title?: string, rows: object[] }>
// UTF-16 LE with BOM so Excel opens it correctly without import wizard.
function _downloadCSV(filename, sections) {
  const esc   = v => { const s = String(v ?? ''); return /[,"\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  const lines = [];
  sections.forEach(({ title, rows }) => {
    if (!rows?.length) return;
    if (title) lines.push(esc(title));
    const cols = Object.keys(rows[0]);
    lines.push(cols.map(esc).join(','));
    rows.forEach(r => lines.push(cols.map(c => esc(r[c])).join(',')));
    lines.push('');
  });
  if (!lines.length) return;
  const str  = 'sep=,\r\n' + lines.join('\r\n');
  const buf  = new ArrayBuffer(2 + str.length * 2);
  const view = new Uint16Array(buf);
  view[0] = 0xFEFF; // UTF-16 LE BOM
  for (let i = 0; i < str.length; i++) view[i + 1] = str.charCodeAt(i);
  const a = Object.assign(document.createElement('a'), {
    href: URL.createObjectURL(new Blob([buf], { type: 'text/csv;charset=utf-16le' })),
    download: filename,
  });
  a.click();
  URL.revokeObjectURL(a.href);
}

// ── Render helpers ──────────────────────────────────────────────────────────────

function _getPagosEnCiclo(pagos, tc, mes, festivosMX) {
  if (!tc?.ciclo || !mes) return pagos || [];
  return (pagos || []).filter(p => {
    if (!p.fecha) return false;
    const dt = new Date(String(p.fecha).includes('T') ? p.fecha : p.fecha + 'T12:00:00');
    let y = dt.getFullYear(), m = dt.getMonth();
    let ci = calcularMes(tc.ciclo, y, m, festivosMX);
    if (ci.fechaCorte < dt) {
      const nx = new Date(y, m + 1, 1);
      ci = calcularMes(tc.ciclo, nx.getFullYear(), nx.getMonth(), festivosMX);
    }
    if (!ci.fechaPago) return false;
    const nom = anteriorNomina(ci.fechaPago, festivosMX);
    return (nom ? toISODate(nom) : toISODate(ci.fechaPago)).slice(0, 7) === mes;
  });
}

// La fecha que de verdad ubica el periodo va arriba y destacada; la fecha de
// compra real baja a referencia chica debajo cuando difieren.
function _fechaCompraCell(item) {
  const real = item.fechaCompra ? fmtDate(item.fechaCompra) : '—';
  if (!item.fechaEfectiva) return real;
  return `<span class="text-info" title="Ubicada en el periodo de esta fecha en vez de la de compra"><i class="bi bi-calendar-event me-1"></i>${fmtDate(item.fechaEfectiva)}</span>`
    + `<br><small class="text-muted" title="Fecha de compra real">${real}</small>`;
}

function _creditoBadge(compraId, creditosMap) {
  const list = creditosMap[compraId] || [];
  if (!list.length) return '';
  const total = list.reduce((s, cr) => s + (Number(cr.monto) || 0), 0);
  return `<span class="text-success ms-1" style="font-size:var(--fs-nano)" title="Saldo a favor aplicado: ${currency(total)}"><i class="bi bi-arrow-return-left"></i> ${currency(total)}</span>`;
}

function renderGroupContado({ inst, items }, idx, cardMap, festivosMX, collapsed = false, pagosMap = {}, expandedDiferidos = new Set(), filtroMes = null, creditosMap = {}) {
  const label      = inst?.nombre || 'Sin institución';
  const color      = inst?.color  || '#607d8b';
  const totalGrupo = items.reduce((s, c) => {
    if (!c.diferido) return s + (Number(c.total) || 0);
    const tc = cardMap[c.tarjetaId];
    const pp = (filtroMes && tc?.ciclo)
      ? _getPagosEnCiclo(pagosMap[c.id], tc, filtroMes, festivosMX)
      : (pagosMap[c.id] || []);
    return s + pp.reduce((ps, p) => ps + (Number(p.monto) || 0), 0);
  }, 0);

  return `
    <div class="accordion-item mb-2">
      <h2 class="accordion-header">
        <button class="accordion-button${collapsed ? ' collapsed' : ''}" type="button"
                data-bs-toggle="collapse" data-bs-target="#acc-c-${idx}">
          <span style="width:10px;height:10px;border-radius:50%;background:${color};margin-right:10px;flex-shrink:0"></span>
          <span class="flex-grow-1">${label}</span>
          <span class="ms-auto me-3 d-flex align-items-center gap-2" style="font-size:0.8rem;color:var(--text-muted)">
            <span>Total: <strong>${currency(totalGrupo)}</strong></span>
            <span class="btn-csv-contado" data-group-idx="${idx}" title="Descargar CSV"
                  style="cursor:pointer;padding:1px 6px;border-radius:4px;border:1px solid var(--border);color:var(--text-muted);background:var(--card-bg);line-height:1.8">
              <i class="bi bi-download" style="pointer-events:none"></i>
            </span>
          </span>
        </button>
      </h2>
      <div id="acc-c-${idx}" class="accordion-collapse collapse${collapsed ? '' : ' show'}">
        <div class="accordion-body p-0">
          <div class="table-wrapper">
            <table class="table">
              <thead><tr>
                <th>Compra</th><th>Tarjeta</th><th>Fecha Compra</th><th>Fecha Pago</th>
                <th class="text-end">Total</th><th></th>
              </tr></thead>
              <tbody>
                ${[...items]
                  .sort((a, b) => (b.fechaCompra || '').localeCompare(a.fechaCompra || ''))
                  .flatMap(c => {
                    const tc = cardMap[c.tarjetaId];
                    const lastFour = c.numeroTarjeta
                      ? String(c.numeroTarjeta).replace(/\s/g, '').slice(-4)
                      : (() => {
                          const nums = Array.isArray(tc?.numeros) ? tc.numeros : [];
                          const n = numeroPorDefecto(nums);
                          return n ? String(n.numero).replace(/\s/g, '').slice(-4) : '';
                        })();

                    const _pagoCell = (fechaISO) => {
                      if (!tc?.ciclo || !fechaISO) return '—';
                      const compra = new Date(String(fechaISO).includes('T') ? fechaISO : fechaISO + 'T12:00:00');
                      let year = compra.getFullYear(), month = compra.getMonth();
                      let p = calcularMes(tc.ciclo, year, month, festivosMX);
                      if (p.fechaCorte < compra) {
                        const next = new Date(year, month + 1, 1);
                        p = calcularMes(tc.ciclo, next.getFullYear(), next.getMonth(), festivosMX);
                      }
                      if (!p.fechaPago) return '—';
                      const lim = fmtDate(toISODate(p.fechaPago));
                      const nom = anteriorNomina(p.fechaPago, festivosMX);
                      return `${nom ? `<span style="color:var(--bs-primary);font-weight:600"><i class="bi bi-wallet2 me-1"></i>${fmtDate(toISODate(nom))}</span><br>` : ''}<small class="text-muted"><i class="bi bi-credit-card me-1" style="font-size:0.7rem"></i>${lim}</small>`;
                    };

                    if (c.diferido) {
                      const allPagos     = (pagosMap[c.id] || []).sort((a, b) => (b.fecha || '').localeCompare(a.fecha || ''));
                      const pagos        = (filtroMes && tc?.ciclo)
                        ? _getPagosEnCiclo(pagosMap[c.id], tc, filtroMes, festivosMX).sort((a, b) => (b.fecha || '').localeCompare(a.fecha || ''))
                        : allPagos;
                      const regTotal     = allPagos.reduce((s, p) => s + (Number(p.monto) || 0), 0);
                      const totalVal     = Number(c.totalDiferido || c.total) || 0;
                      const pend         = totalVal - regTotal;
                      const allRegistered = pend < 0.005;
                      const expanded     = expandedDiferidos.has(c.id);
                      const bonif        = !!tc?.inst?.bonificacionConIva;

                      const parentRow = `<tr class="table-warning" style="cursor:pointer" data-toggle-diferido="${c.id}">
                        <td>
                          <span data-dif-icon class="me-1" style="font-size:0.8rem">${expanded ? '▼' : '▶'}</span>
                          <span class="fw-500">${c.compra}</span>
                          <span class="badge bg-warning text-dark ms-1" style="font-size:var(--fs-nano)">Diferido</span>
                          ${c.enlaceCompra ? `<a href="${c.enlaceCompra}" target="_blank" rel="noopener" class="ms-1 text-muted"><i class="bi bi-box-arrow-up-right" style="font-size:0.72rem"></i></a>` : ''}
                          <span style="font-size:0.7rem" class="${allRegistered ? 'text-success' : 'text-danger'}">
                            ${allRegistered ? '✓' : `○ ${currency(Math.max(0, pend))}`}
                          </span>
                          ${_creditoBadge(c.id, creditosMap)}
                        </td>
                        <td style="white-space:nowrap">${tc?.nombre || '—'}${lastFour ? ' ···' + lastFour : ''}</td>
                        <td style="white-space:nowrap">${_fechaCompraCell(c)}</td>
                        <td style="white-space:nowrap">${_pagoCell(filtroMes && pagos.length ? pagos[0].fecha : c.fechaCompra)}</td>
                        <td class="text-end">
                          ${_bonifTotal(c, totalVal, bonif)}
                        </td>
                        <td>
                          <div class="d-flex gap-1">
                            ${!allRegistered ? `<button class="btn-icon btn-add-pago-diferido" data-id="${c.id}" data-coleccion="contado" title="Registrar pago"><i class="bi bi-plus-circle"></i></button>` : ''}
                            <button class="btn-icon btn-credito-compra" data-id="${c.id}" data-coleccion="contado" title="Saldo a favor (cancelación, bonificación...)"><i class="bi bi-arrow-return-left"></i></button>
                            <button class="btn-icon btn-edit-contado" data-id="${c.id}"><i class="bi bi-pencil"></i></button>
                            <button class="btn-icon danger btn-del-contado" data-id="${c.id}"><i class="bi bi-trash3"></i></button>
                          </div>
                        </td>
                      </tr>`;

                      const pagoRows = expanded ? pagos.map(p => `
                        <tr data-pago-de="${c.id}" class="row-highlight">
                          <td style="padding-left:28px;color:var(--text-muted);font-size:0.85rem">└ Pago ${fmtDate(p.fecha)}</td>
                          <td></td>
                          <td style="white-space:nowrap">${p.fecha ? fmtDate(p.fecha) : '—'}</td>
                          <td>—</td>
                          <td class="text-end">${currency(p.monto)}</td>
                          <td>
                            <div class="d-flex gap-1">
                              <button class="btn-icon btn-edit-pago-diferido" data-id="${p.id}" title="Editar pago"><i class="bi bi-pencil"></i></button>
                              <button class="btn-icon danger btn-del-pago-diferido" data-id="${p.id}" data-compra-id="${c.id}" title="Eliminar pago"><i class="bi bi-trash3"></i></button>
                            </div>
                          </td>
                        </tr>`).join('') : '';

                      return [parentRow, pagoRows];
                    }

                    return [`<tr>
                      <td>
                        <div class="fw-500">
                          ${c.compra}
                          ${c.enlaceCompra ? `<a href="${c.enlaceCompra}" target="_blank" rel="noopener" class="ms-1 text-muted" title="Abrir enlace"><i class="bi bi-box-arrow-up-right" style="font-size:0.72rem"></i></a>` : ''}
                          ${_creditoBadge(c.id, creditosMap)}
                        </div>
                      </td>
                      <td style="white-space:nowrap">${tc?.nombre || '—'}${lastFour ? ' ···' + lastFour : ''}</td>
                      <td style="white-space:nowrap">${_fechaCompraCell(c)}</td>
                      <td style="white-space:nowrap">${_pagoCell(c.fechaCompra)}</td>
                      <td class="text-end">${_bonifTotal(c, Number(c.total) || 0, !!tc?.inst?.bonificacionConIva)}</td>
                      <td>
                        <div class="d-flex gap-1">
                          <button class="btn-icon btn-credito-compra" data-id="${c.id}" data-coleccion="contado" title="Saldo a favor (cancelación, bonificación...)"><i class="bi bi-arrow-return-left"></i></button>
                          <button class="btn-icon btn-edit-contado" data-id="${c.id}"><i class="bi bi-pencil"></i></button>
                          <button class="btn-icon danger btn-del-contado" data-id="${c.id}"><i class="bi bi-trash3"></i></button>
                        </div>
                      </td>
                    </tr>`];
                  }).join('')}
              </tbody>
            </table>
          </div>
        </div>
      </div>
    </div>`;
}

function calcularPagos(ciclo, fechaCompra, mesesTotal, festivosMX, mesesSinCobro = []) {
  if (!ciclo || !fechaCompra || !mesesTotal) return { primerPago: null, ultimoPago: null, periodos: [] };

  const periodos = periodosPlazo(ciclo, fechaCompra, mesesTotal, festivosMX, mesesSinCobro);
  const compra = new Date(String(fechaCompra).includes('T') ? fechaCompra : fechaCompra + 'T12:00:00');
  let year  = compra.getFullYear();
  let month = compra.getMonth();
  if (calcularMes(ciclo, year, month, festivosMX).fechaCorte < compra) {
    const next = new Date(year, month + 1, 1);
    year  = next.getFullYear();
    month = next.getMonth();
  }

  return {
    primerPago: periodos[0]?.fechaPago || null,
    ultimoPago: periodos.at(-1)?.fechaPago || null,
    periodos, cicloYear: year, cicloMonth: month,
  };
}

function renderGroupMsi({ inst, items }, idx, cardMap, festivosMX, filtro, collapsed = false, pagosMap = {}, expandedDiferidos = new Set(), creditosMap = {}) {
  const label        = inst?.nombre || 'Sin institución';
  const color        = inst?.color  || '#607d8b';
  const mostrarTotal = filtro !== 'curso';
  const deuda        = items.reduce((s, m) => s + (Number(m.restante) || 0), 0);
  const mens         = items.reduce((s, m) => {
    if (!m.diferido) return s + (Number(m.mensualidad) || 0);
    return s + (pagosMap[m.id] || []).reduce((ps, p) => ps + (Number(p.mensualidad ?? m.mensualidad ?? p.monto) || 0), 0);
  }, 0);
  const totalGrupo   = items.reduce((s, m) => s + (Number(m.total) || 0), 0);

  const headerStats = mostrarTotal
    ? `<span>Total: <strong>${currency(totalGrupo)}</strong></span>`
    : `<span>Deuda: <strong>${currency(deuda)}</strong></span>
       <span class="d-none d-sm-inline">Mensualidad: <strong>${currency(mens)}</strong></span>`;

  const thUltimo   = filtro === 'liquidados' ? 'Completado' : 'Último Pago';
  const thRestante = mostrarTotal ? 'Total' : 'Restante';

  return `
    <div class="accordion-item mb-2">
      <h2 class="accordion-header">
        <button class="accordion-button${collapsed ? ' collapsed' : ''}" type="button"
                data-bs-toggle="collapse" data-bs-target="#acc-m-${idx}">
          <span style="width:10px;height:10px;border-radius:50%;background:${color};margin-right:10px;flex-shrink:0"></span>
          <span class="flex-grow-1">${label}</span>
          <span class="ms-auto me-3 d-flex align-items-center gap-2" style="font-size:0.8rem;color:var(--text-muted)">
            <span class="d-flex gap-3">${headerStats}</span>
            <span class="btn-csv-msi" data-group-idx="${idx}" title="Descargar CSV"
                  style="cursor:pointer;padding:1px 6px;border-radius:4px;border:1px solid var(--border);color:var(--text-muted);background:var(--card-bg);line-height:1.8">
              <i class="bi bi-download" style="pointer-events:none"></i>
            </span>
          </span>
        </button>
      </h2>
      <div id="acc-m-${idx}" class="accordion-collapse collapse${collapsed ? '' : ' show'}">
        <div class="accordion-body p-0">
          <div class="table-wrapper">
            <table class="table">
              <thead><tr>
                <th>Compra</th><th>Tarjeta</th><th class="text-center">Meses</th><th style="white-space:nowrap">Fecha compra</th>
                <th>Primer Pago</th>
                ${filtro === 'curso' ? `<th>Próximo Pago</th>` : ''}
                <th>${thUltimo}</th>
                <th class="text-end">Mensualidad</th>
                <th class="text-end">${thRestante}</th>
                ${filtro === 'curso' ? `<th class="text-end">Total</th>` : ''}
                <th></th>
              </tr></thead>
              <tbody>
                ${[...items]
                  .sort((a, b) => (b.fechaCompra || '').localeCompare(a.fechaCompra || ''))
                  .flatMap(m => {
                    const tc = cardMap[m.tarjetaId];
                    const { primerPago, ultimoPago, periodos } = calcularPagos(
                      tc?.ciclo, m.fechaEfectiva || m.fechaCompra, Number(m.mesesTotal) || 0, festivosMX, m.mesesSinCobro
                    );
                    const nomPrimero = primerPago ? anteriorNomina(primerPago, festivosMX) : null;
                    const nomUltimo  = ultimoPago  ? anteriorNomina(ultimoPago,  festivosMX) : null;

                    const lastFour = m.numeroTarjeta
                      ? String(m.numeroTarjeta).replace(/\s/g, '').slice(-4)
                      : (() => {
                          const nums = Array.isArray(tc?.numeros) ? tc.numeros : [];
                          const n = numeroPorDefecto(nums);
                          return n ? String(n.numero).replace(/\s/g, '').slice(-4) : '';
                        })();

                    const _pagoMuted = (nom, limite) =>
                      `<span><i class="bi bi-wallet2 me-1 text-muted" style="font-size:0.75rem"></i>${fmtDate(toISODate(nom))}</span><br>
                       <small class="text-muted"><i class="bi bi-credit-card me-1" style="font-size:0.7rem"></i>${fmtDate(toISODate(limite))}</small>`;

                    const _pagoHighlight = (nom, limite) =>
                      `<span style="color:var(--bs-primary);font-weight:600"><i class="bi bi-wallet2 me-1"></i>${fmtDate(toISODate(nom))}</span><br>
                       <small class="text-muted"><i class="bi bi-credit-card me-1" style="font-size:0.7rem"></i>${fmtDate(toISODate(limite))}</small>`;

                    const primerPagoCell = nomPrimero ? _pagoMuted(nomPrimero, primerPago) : '—';

                    // Diferido parent row
                    if (m.diferido) {
                      const pagos        = (pagosMap[m.id] || []).sort((a, b) => (b.fecha || '').localeCompare(a.fecha || ''));
                      const pendingAmount = Number(m.total) || 0;
                      const allRegistered = pendingAmount < 0.005;
                      const bonif         = !!tc?.inst?.bonificacionConIva;
                      const expanded      = expandedDiferidos.has(m.id);
                      const sumPagosMonto = pagos.reduce((s, p) => s + (Number(p.monto) || 0), 0);
                      const totalOrigMsi  = Number(m.totalDiferido) || (pendingAmount + sumPagosMonto);

                      // Aggregate across registered pagos
                      const sumMesesPagados  = pagos.reduce((s, p) => s + (Number(p.mesesPagados) || 0), 0);
                      const sumMensualidad  = pagos.reduce((s, p) => s + (Number(p.mensualidad != null ? p.mensualidad : m.mensualidad) || 0), 0);
                      const sumRestante     = pagos.reduce((s, p) => {
                        const mens = Number(p.mensualidad != null ? p.mensualidad : m.mensualidad) || 0;
                        return s + (p.restante != null ? Number(p.restante) : Math.max(0, Number(p.monto) - mens * (Number(p.mesesPagados) || 0)));
                      }, 0);
                      const totalRestante    = sumRestante + pendingAmount;
                      const totalMensualidad = sumMensualidad + (pendingAmount > 0 && m.mesesTotal ? pendingAmount / m.mesesTotal : 0);
                      const totalDif  = totalOrigMsi;

                      // Detectar si los pagos pertenecen a distintos ciclos
                      const _pagosCicloKeys = pagos.map(p => {
                        if (!tc?.ciclo) return null;
                        const { cicloYear: cy, cicloMonth: cm } = calcularPagos(tc.ciclo, p.fecha, Number(m.mesesTotal) || 0, festivosMX);
                        return cy != null ? `${cy}-${cm}` : null;
                      });
                      const multiCiclo = new Set(_pagosCicloKeys.filter(Boolean)).size > 1;

                      // Progreso padre
                      const totalMesesPosibles = (Number(m.mesesTotal) || 1) * Math.max(1, pagos.length);
                      const sumMonto = sumPagosMonto;
                      const pctParent = multiCiclo
                        ? Math.min(100, Math.round(sumMonto > 0
                            ? pagos.reduce((s, p) => s + (Number(p.mesesPagados) || 0) / (Number(m.mesesTotal) || 1) * ((Number(p.monto) || 0) / sumMonto), 0) * 100
                            : 0))
                        : Math.min(100, Math.round(sumMesesPagados / totalMesesPosibles * 100));
                      const doneParent = allRegistered && pagos.length > 0 && pagos.every(p => {
                        const mens = Number(p.mensualidad != null ? p.mensualidad : m.mensualidad) || 0;
                        return (p.restante != null ? Number(p.restante) : Math.max(0, Number(p.monto) - mens * (Number(p.mesesPagados) || 0))) <= 0;
                      });

                      // Primer/último/próximo pago from registered pagos
                      let difPrimerCell = '—', difUltimoCell = '—', difProximoCell = '—';
                      if (pagos.length > 0) {
                        let earliestPrimer = null, latestUltimo = null;
                        for (const p of pagos) {
                          const { primerPago, ultimoPago } = calcularPagos(tc?.ciclo, p.fecha, Number(m.mesesTotal) || 0, festivosMX);
                          if (primerPago && (!earliestPrimer || primerPago < earliestPrimer)) earliestPrimer = primerPago;
                          if (ultimoPago  && (!latestUltimo  || ultimoPago  > latestUltimo))  latestUltimo  = ultimoPago;
                        }
                        if (earliestPrimer) { const n = anteriorNomina(earliestPrimer, festivosMX); difPrimerCell = n ? _pagoMuted(n, earliestPrimer) : fmtDate(toISODate(earliestPrimer)); }
                        if (latestUltimo)   { const n = anteriorNomina(latestUltimo,   festivosMX); difUltimoCell = n ? _pagoMuted(n, latestUltimo)   : fmtDate(toISODate(latestUltimo)); }
                        if (filtro === 'curso') {
                          let earliest = null;
                          for (const p of pagos) {
                            const mp = Number(p.mesesPagados) || 0;
                            if (mp >= Number(m.mesesTotal)) continue;
                            const { cicloYear: cy, cicloMonth: cm } = calcularPagos(tc?.ciclo, p.fecha, Number(m.mesesTotal) || 0, festivosMX);
                            if (cy == null) continue;
                            const nx = new Date(cy, cm + mp, 1);
                            const pp = calcularMes(tc.ciclo, nx.getFullYear(), nx.getMonth(), festivosMX);
                            if (pp?.fechaPago && (!earliest || pp.fechaPago < earliest.fp)) earliest = { fp: pp.fechaPago, nom: anteriorNomina(pp.fechaPago, festivosMX) };
                          }
                          if (earliest) difProximoCell = earliest.nom ? _pagoHighlight(earliest.nom, earliest.fp) : fmtDate(toISODate(earliest.fp));
                        }
                      }

                      const parentRow = `<tr class="table-warning" style="cursor:pointer" data-toggle-diferido-msi="${m.id}">
                        <td>
                          <span data-dif-icon class="me-1" style="font-size:0.8rem">${expanded ? '▼' : '▶'}</span>
                          <span class="fw-500">${m.compra}</span>
                          <span class="badge bg-warning text-dark ms-1" style="font-size:var(--fs-nano)">Diferido</span>
                          ${m.enlaceCompra ? `<a href="${m.enlaceCompra}" target="_blank" rel="noopener" class="ms-1 text-muted"><i class="bi bi-box-arrow-up-right" style="font-size:0.72rem"></i></a>` : ''}
                          ${_creditoBadge(m.id, creditosMap)}
                          <div class="d-flex align-items-center gap-2 mt-1">
                            <div class="progress" style="width:120px;flex-shrink:0">
                              <div class="progress-bar ${doneParent ? 'bg-success' : 'bg-primary'}" style="width:${pctParent}%"></div>
                            </div>
                            <span style="font-size:0.7rem;white-space:nowrap" class="${allRegistered ? 'text-success' : 'text-danger'}">
                              ${allRegistered ? '✓' : `○ ${currency(pendingAmount)}`}
                            </span>
                          </div>
                        </td>
                        <td style="white-space:nowrap">${tc?.nombre || '—'}${lastFour ? ' ···' + lastFour : ''}</td>
                        <td class="text-center">${(() => {
                          if (!multiCiclo) return `${sumMesesPagados}/${m.mesesTotal || 0}`;
                          const mn = Math.min(...pagos.map(p => Number(p.mesesPagados) || 0));
                          const mx = Math.max(...pagos.map(p => Number(p.mesesPagados) || 0));
                          return mn === mx ? `${mn}/${m.mesesTotal || 0}` : `${mn}–${mx}/${m.mesesTotal || 0}`;
                        })()}</td>
                        <td style="white-space:nowrap">${_fechaCompraCell(m)}</td>
                        <td style="white-space:nowrap">${difPrimerCell}</td>
                        ${filtro === 'curso' ? `<td style="white-space:nowrap">${difProximoCell}</td>` : ''}
                        <td style="white-space:nowrap">${difUltimoCell}</td>
                        <td class="text-end">${currency(totalMensualidad)}${doneParent ? ' <span class="text-success">✓</span>' : ''}</td>
                        <td class="text-end ${doneParent ? 'text-success' : 'fw-bold'}">
                          ${currency(totalRestante)}${doneParent ? ' <span class="text-success">✓</span>' : ''}
                        </td>
                        ${filtro === 'curso' ? `<td class="text-end">${_bonifTotal(m, Number(m.totalDiferido || 0), bonif)}</td>` : ''}
                        <td>
                          <div class="d-flex gap-1">
                            ${!allRegistered ? `<button class="btn-icon btn-add-pago-diferido-msi" data-id="${m.id}" data-coleccion="msi" title="Registrar pago"><i class="bi bi-plus-circle"></i></button>` : ''}
                            <button class="btn-icon btn-credito-compra" data-id="${m.id}" data-coleccion="msi" title="Saldo a favor (cancelación, bonificación...)"><i class="bi bi-arrow-return-left"></i></button>
                            <button class="btn-icon btn-edit-msi" data-id="${m.id}"><i class="bi bi-pencil"></i></button>
                            <button class="btn-icon danger btn-del-msi" data-id="${m.id}"><i class="bi bi-trash3"></i></button>
                          </div>
                        </td>
                      </tr>`;

                      const pagoRows = expanded ? pagos.map(p => {
                        const pMens   = Number(p.mensualidad != null ? p.mensualidad : m.mensualidad) || 0;
                        const pMesPag = Number(p.mesesPagados) || 0;
                        const pRest   = p.restante != null ? Number(p.restante) : Math.max(0, Number(p.monto) - pMens * pMesPag);
                        const pDone   = pRest <= 0 || pMesPag >= Number(m.mesesTotal);
                        const pPct    = Math.round(pMesPag / (Number(m.mesesTotal) || 1) * 100);
                        const { primerPago: pp1, ultimoPago: up1, cicloYear: cy1, cicloMonth: cm1 } = calcularPagos(tc?.ciclo, p.fecha, Number(m.mesesTotal) || 0, festivosMX);
                        const nomPp1  = pp1 ? anteriorNomina(pp1, festivosMX) : null;
                        const nomUp1  = up1 ? anteriorNomina(up1, festivosMX) : null;
                        const pPrimerCell = nomPp1 ? _pagoMuted(nomPp1, pp1) : '—';
                        const pUltimoCell = nomUp1 ? _pagoMuted(nomUp1, up1) : '—';
                        let pProximoCell = '—';
                        if (filtro === 'curso' && !pDone && cy1 != null && pMesPag < Number(m.mesesTotal)) {
                          const nx = new Date(cy1, cm1 + pMesPag, 1);
                          const ppn = calcularMes(tc.ciclo, nx.getFullYear(), nx.getMonth(), festivosMX);
                          if (ppn?.fechaPago) { const n = anteriorNomina(ppn.fechaPago, festivosMX); pProximoCell = n ? _pagoHighlight(n, ppn.fechaPago) : fmtDate(toISODate(ppn.fechaPago)); }
                        }
                        return `<tr data-pago-de="${m.id}" class="row-highlight">
                          <td style="padding-left:28px;color:var(--text-muted);font-size:0.85rem">
                            └ Pago ${fmtDate(p.fecha)}
                            ${multiCiclo ? `<div class="progress mt-1" style="width:100px"><div class="progress-bar ${pDone ? 'bg-success' : 'bg-primary'}" style="width:${pPct}%"></div></div>` : ''}
                          </td>
                          <td></td>
                          <td class="text-center">${multiCiclo ? `${pMesPag}/${m.mesesTotal || 0}` : '—'}</td>
                          <td style="white-space:nowrap">${p.fecha ? fmtDate(p.fecha) : '—'}</td>
                          <td style="white-space:nowrap">${multiCiclo ? pPrimerCell : '—'}</td>
                          ${filtro === 'curso' ? `<td style="white-space:nowrap">${multiCiclo ? pProximoCell : '—'}</td>` : ''}
                          <td style="white-space:nowrap">${multiCiclo ? pUltimoCell : '—'}</td>
                          <td class="text-end">${currency(pMens)}</td>
                          <td class="text-end ${pDone ? 'text-success' : 'fw-bold'}">${pDone ? '✓ Pagado' : currency(pRest)}</td>
                          ${filtro === 'curso' ? `<td class="text-end">${currency(p.monto)}</td>` : ''}
                          <td>
                            <div class="d-flex gap-1">
                              <button class="btn-icon btn-edit-pago-msi-plan" data-id="${p.id}" title="Editar plan"><i class="bi bi-pencil"></i></button>
                              ${!pDone ? `<button class="btn-icon btn-pagar-cuota-diferido" data-id="${p.id}" data-compra-id="${m.id}" title="Pagar cuota"><i class="bi bi-coin"></i></button>` : ''}
                              <button class="btn-icon danger btn-del-pago-diferido-msi" data-id="${p.id}" data-compra-id="${m.id}" title="Eliminar"><i class="bi bi-trash3"></i></button>
                            </div>
                          </td>
                        </tr>`;
                      }).join('') : '';

                      return [parentRow, pagoRows];
                    }

                    const restanteEfectivo = m.restante != null
                      ? Number(m.restante)
                      : Math.max(0, (Number(m.total) || 0) - (Number(m.mensualidad) || 0) * (Number(m.mesesPagados) || 0));

                    const done = m.liquidado || restanteEfectivo <= 0;
                    const pct  = m.liquidado ? 100
                      : Math.round((Number(m.mesesPagados) || 0) / (Number(m.mesesTotal) || 1) * 100);

                    const restanteVal = mostrarTotal
                      ? currency(m.total)
                      : (m.liquidado ? '✓ Completado' : done ? '✓ Pagado' : currency(restanteEfectivo));
                    const restanteCls = mostrarTotal ? '' : done ? 'text-success' : 'fw-bold';

                    const isLiquidado = (filtro === 'liquidados' || m.liquidado) && m.fechaLiquidacion;

                    const ultimoPagoCell = isLiquidado
                      ? fmtDate(m.fechaLiquidacion)
                      : nomUltimo ? _pagoMuted(nomUltimo, ultimoPago) : '—';

                    let proximoPagoCell = '—';
                    if (!m.liquidado && primerPago && Number(m.mesesPagados) < Number(m.mesesTotal)) {
                      const pp = periodos[Number(m.mesesPagados) || 0];
                      if (pp?.fechaPago) {
                        const nomPx = anteriorNomina(pp.fechaPago, festivosMX);
                        proximoPagoCell = nomPx ? _pagoHighlight(nomPx, pp.fechaPago) : fmtDate(toISODate(pp.fechaPago));
                      }
                    }

                    return [`<tr class="${done ? 'table-success' : ''}">
                      <td>
                        <div class="fw-500">
                          ${m.compra}
                          ${m.enlaceCompra ? `<a href="${m.enlaceCompra}" target="_blank" rel="noopener" class="ms-1 text-muted" title="Abrir enlace"><i class="bi bi-box-arrow-up-right" style="font-size:0.72rem"></i></a>` : ''}
                          ${_creditoBadge(m.id, creditosMap)}
                        </div>
                        ${(m.mesesSinCobro || []).map(mes => `
                          <button type="button" class="btn btn-link btn-sm p-0 me-2 text-warning-emphasis btn-quitar-sin-cobro"
                                  data-id="${m.id}" data-mes="${mes}" style="font-size:var(--fs-nano)"
                                  title="El banco no cobró este mes y la cuota se recorrió. Toca para deshacer.">
                            Sin cobro ${fmtMonth(mes)} <i class="bi bi-x-circle"></i></button>`).join('')}
                        <div class="progress mt-1" style="width:120px">
                          <div class="progress-bar ${done ? 'bg-success' : 'bg-primary'}" style="width:${pct}%"></div>
                        </div>

                      </td>
                      <td style="white-space:nowrap">${tc?.nombre || '—'}${lastFour ? ' ···' + lastFour : ''}</td>
                      <td class="text-center">${m.mesesPagados || 0}/${m.mesesTotal || 0}</td>
                      <td style="white-space:nowrap">${_fechaCompraCell(m)}</td>
                      <td style="white-space:nowrap">${primerPagoCell}</td>
                      ${filtro === 'curso' ? `<td style="white-space:nowrap">${proximoPagoCell}</td>` : ''}
                      <td style="white-space:nowrap">${ultimoPagoCell}</td>
                      <td class="text-end">${currency(m.mensualidad)}</td>
                      <td class="text-end ${restanteCls}">
                        ${mostrarTotal ? _bonifTotal(m, Number(m.total) || 0, !!tc?.inst?.bonificacionConIva) : restanteVal}
                      </td>
                      ${filtro === 'curso' ? `<td class="text-end">${_bonifTotal(m, Number(m.total) || 0, !!tc?.inst?.bonificacionConIva)}</td>` : ''}
                      <td>
                        <div class="d-flex gap-1">
                          ${!m.liquidado && Number(m.mesesPagados) < Number(m.mesesTotal) ? `<button class="btn-icon btn-pagar-msi" data-id="${m.id}" title="Registrar pago de mensualidad"><i class="bi bi-coin"></i></button>` : ''}
                          ${!m.liquidado ? `<button class="btn-icon btn-liquidar-msi" data-id="${m.id}" title="Completar"><i class="bi bi-check-circle"></i></button>` : ''}
                          <button class="btn-icon btn-credito-compra" data-id="${m.id}" data-coleccion="msi" title="Saldo a favor (cancelación, bonificación...)"><i class="bi bi-arrow-return-left"></i></button>
                          <button class="btn-icon btn-edit-msi" data-id="${m.id}"><i class="bi bi-pencil"></i></button>
                          <button class="btn-icon danger btn-del-msi" data-id="${m.id}"><i class="bi bi-trash3"></i></button>
                        </div>
                      </td>
                    </tr>`];
                  }).join('')}
              </tbody>
            </table>
          </div>
        </div>
      </div>
    </div>`;
}

// ── Card select options (shared) ────────────────────────────────────────────────

// ── Pre-registro de compra vía parámetros de URL (#/compras?desc=...&total=...) ──────

// Fallback: el Apps Script ya no manda este enlace (ahora escribe una
// notificación en Firestore y la app la procesa desde #/notificaciones), pero
// los correos viejos que sigan en la bandeja tienen que seguir funcionando.
// La conversión en sí vive en utils porque la comparte esa sección, que recibe
// exactamente los mismos campos desde Firestore en vez de la URL.
function _prefillDesdeQuery(query, tarjetas, contadoItems, msiItems) {
  return prefillDesdeDatos(Object.fromEntries(query), tarjetas, contadoItems, msiItems);
}

function buildCardOptions(item, instituciones, tarjetas, soloCredito = false) {
  const instMap = Object.fromEntries(instituciones.map(i => [i.id, i]));
  const lista   = tarjetasSeleccionables(soloCredito ? tarjetas.filter(t => t.tipo === 'credito') : tarjetas, item?.tarjetaId);

  // El texto del <option> se muestra tal cual cuando el <select> colapsa a la
  // opción elegida — ahí se pierde el <optgroup> que hoy da el nombre del
  // banco, así que la institución va siempre en el texto, no solo en Favoritas.
  const _cardOpts = cards => cards
    .sort((a, b) => a.nombre.localeCompare(b.nombre, 'es'))
    .flatMap(t => {
      const numeros  = numerosSeleccionables(t, item?.tarjetaId === t.id ? item?.numeroTarjeta : null);
      const all      = [...numeros.filter(n => n.formato === 'fisica'  && n.numero),
                        ...numeros.filter(n => n.formato === 'digital' && n.numero)];
      const instPrefix = instMap[t.institucionId]?.nombre
        ? `${instMap[t.institucionId].nombre} — ` : '';
      if (!all.length) {
        const sel = item?.tarjetaId === t.id && !item?.numeroTarjeta ? 'selected' : '';
        return [`<option value="${t.id}::" ${sel}>${instPrefix}${t.nombre}</option>`];
      }
      // Física y digital pueden guardar el MISMO número (p.ej. una tarjeta
      // física dada de alta también como digital para un wallet). En ese caso
      // dos <option> calificarían como "selected" — y el HTML solo respeta el
      // ÚLTIMO cuando hay varios, así que sin esta guarda ganaría la digital
      // (va después en `all`) aunque matchTarjetaPorTerminacion haya elegido
      // la física. Se marca nada más la primera coincidencia.
      let yaMarcado = false;
      return all.map(n => {
        const last4 = String(n.numero).replace(/\s/g, '').slice(-4);
        const tipo  = n.formato === 'fisica' ? 'Física' : 'Digital';
        const coincide = item?.tarjetaId === t.id && item?.numeroTarjeta === n.numero;
        const sel = coincide && !yaMarcado ? 'selected' : '';
        if (coincide) yaMarcado = true;
        return `<option value="${t.id}::${n.numero}" ${sel}>${instPrefix}${t.nombre} ···${last4} (${tipo}${n.baja ? ', baja' : ''})</option>`;
      });
    }).join('');

  // Favoritas primero
  const favoritas = lista.filter(t => t.favorita);
  const normales  = lista.filter(t => !t.favorita);

  const favGroup = favoritas.length
    ? `<optgroup label="⭐ Favoritas">${_cardOpts(favoritas)}</optgroup>`
    : '';

  const byInst = {};
  normales.forEach(t => {
    const id = t.institucionId || '__';
    if (!byInst[id]) byInst[id] = { inst: instMap[id] || null, cards: [] };
    byInst[id].cards.push(t);
  });
  const instGroups = Object.values(byInst)
    .sort((a, b) => (a.inst?.nombre || '').localeCompare(b.inst?.nombre || '', 'es'))
    .map(({ inst, cards }) =>
      `<optgroup label="${inst?.nombre || 'Sin institución'}">${_cardOpts(cards)}</optgroup>`)
    .join('');

  return favGroup + instGroups;
}

// ── Modal De Contado ────────────────────────────────────────────────────────────

// ── Bonificación helpers ────────────────────────────────────────────────────────

// Campos de bonificación de los modales: ver utils/bonif-form.js.

// ── Fecha de liquidación (opcional) ─────────────────────────────────────────
// Campo interno `fechaEfectiva` — distinto de `fechaLiquidacion`/`liquidado`
// (eso es "Completar", en A Plazos: marcar una compra como ya pagada del
// todo). Esta es la fecha en la que el banco realmente registró la compra en
// el estado de cuenta, cuando difiere de la fecha de compra — ubica el
// periodo/ciclo en Impacto y en los filtros de Compras en vez de fechaCompra.

function _fechaEfectivaFields(compra, suffix) {
  return `
    <div class="col-12">
      <div class="form-check form-switch mb-1">
        <input class="form-check-input" type="checkbox" id="chk-fecha-efectiva-${suffix}" ${compra?.fechaEfectiva ? 'checked' : ''}>
        <label class="form-check-label" for="chk-fecha-efectiva-${suffix}">Fecha de liquidación (opcional)</label>
        <small class="text-muted ms-2">Si el banco la registró en el estado de cuenta en otra fecha, úsala para ubicar el periodo en vez de la fecha de compra</small>
      </div>
      <div id="wrap-fecha-efectiva-${suffix}" class="mt-1" style="display:${compra?.fechaEfectiva ? 'block' : 'none'}">
        <input type="date" class="form-control" id="input-fecha-efectiva-${suffix}" value="${(compra?.fechaEfectiva || '').slice(0, 10)}">
      </div>
    </div>`;
}

function _wireFechaEfectiva(suffix, fechaCompraFieldSelector) {
  const chk   = document.getElementById(`chk-fecha-efectiva-${suffix}`);
  const wrap  = document.getElementById(`wrap-fecha-efectiva-${suffix}`);
  const input = document.getElementById(`input-fecha-efectiva-${suffix}`);
  chk?.addEventListener('change', () => {
    wrap.style.display = chk.checked ? '' : 'none';
    if (chk.checked && !input.value) {
      const fc = document.querySelector(fechaCompraFieldSelector)?.value;
      if (fc) input.value = fc;
    }
  });
}

function _saveFechaEfectiva(data, suffix) {
  const chk   = document.getElementById(`chk-fecha-efectiva-${suffix}`);
  const input = document.getElementById(`input-fecha-efectiva-${suffix}`);
  data.fechaEfectiva = (chk?.checked && input?.value) ? input.value : null;
}

function _bonifBadge(item) {
  // Solo muestra indicador pequeño en el nombre; el detalle va junto al total
  const b = item?.bonificacion;
  if (!b) return '';
  const vencido = b.fechaMaxima < toISODate(new Date());
  return `<span class="${vencido ? 'text-danger' : 'text-success'}" style="font-size:0.7rem"><i class="bi bi-gift"></i></span>`;
}

/**
 * Bonificación ligada (módulo Bonificaciones) de cada compra, por id:
 * `{ bonif, d }` con `d` su parte de la distribución (ver calcularDistribucion).
 * Se recalcula en cada `renderView`.
 */
let _bonifLigadas = new Map();

/** Clase de color según el estado de una bonificación: aplicada / vencida / pendiente. */
function _clsBonif(b) {
  return b.aplicada ? 'text-success' : b.fechaMaxima < toISODate(new Date()) ? 'text-danger' : 'text-warning';
}

/**
 * Datos comunes de la bonificación de una compra, sea manual (`bonificacion`) o
 * ligada (`bonificacionId`): `{ aplicada, fechaMaxima, enlace }`, o null.
 */
function _bonifInfo(item) {
  if (item?.bonificacionId) {
    const b = _bonifLigadas.get(item.id)?.bonif;
    return b ? { aplicada: !!b.aplicada, fechaMaxima: b.fechaMaxima, enlace: b.enlace } : null;
  }
  return item?.bonificacion || null;
}

function _bonifTotal(item, totalVal, conIva = false) {
  if (item?.bonificacionId) return _bonifLigadaTotal(item, totalVal);
  const b = item?.bonificacion;
  if (!b) return `<span class="fw-bold">${currency(totalVal)}</span>`;
  const montoBase = b.tipo === 'porcentaje' ? totalVal * (b.valor / 100) : Number(b.valor);
  const monto     = conIva ? montoBase * 1.16 : montoBase;
  const final     = totalVal - monto;
  const label     = b.tipo === 'porcentaje' ? `${b.valor}%` : currency(b.valor);
  const vencido = b.fechaMaxima < toISODate(new Date());
  const cls     = b.aplicada ? 'text-success' : vencido ? 'text-danger' : 'text-warning';
  return `
    <span class="fw-bold ${cls}">${currency(final)}</span>
    <span class="text-muted text-decoration-line-through ms-1" style="font-size:0.78rem">${currency(totalVal)}</span>
    <br><span class="${cls}" style="font-size:0.7rem"><i class="bi bi-gift me-1"></i>${label}${b.tipo === 'porcentaje' ? ` = ${currency(montoBase)}` : ''}${b.conIva ? ` +IVA = ${currency(monto)}` : ''} · ${fmtDate(b.fechaMaxima)}${b.enlace ? ` <a href="${b.enlace}" target="_blank" rel="noopener" class="${cls}" title="Ver promoción"><i class="bi bi-box-arrow-up-right" style="font-size:var(--fs-mini)"></i></a>` : ''}</span>`;
}

/**
 * Monto con bonificación ligada: neto, total tachado y la parte que le toca de la
 * bonificación (monto y % respecto al total de la compra). Si su orden / el
 * acumulado no alcanza el mínimo, el total va sin descuento y se indica.
 */
function _bonifLigadaTotal(item, totalVal) {
  const l = _bonifLigadas.get(item.id);
  if (!l?.d) return `<span class="fw-bold">${currency(totalVal)}</span>`;
  const { bonif, d } = l;
  const titulo = `${bonif.nombre}${d.folio ? ` · Folio ${d.folio}` : ''}`;
  if (!d.califica) {
    return `<span class="fw-bold">${currency(totalVal)}</span>
      <br><span class="text-muted" style="font-size:0.7rem" title="${titulo}"><i class="bi bi-gift me-1"></i>${bonif.nombre} · no alcanza mínimo</span>`;
  }
  const cls = _clsBonif(bonif);
  return `
    <span class="fw-bold ${cls}">${currency(totalVal - d.monto)}</span>
    <span class="text-muted text-decoration-line-through ms-1" style="font-size:0.78rem">${currency(totalVal)}</span>
    <br><span class="${cls}" style="font-size:0.7rem" title="${titulo}"><i class="bi bi-gift me-1"></i>${bonif.nombre}: ${currency(d.monto)} (${d.pct.toFixed(1)}%) · ${fmtDate(bonif.fechaMaxima)}${bonif.enlace ? ` <a href="${bonif.enlace}" target="_blank" rel="noopener" class="${cls}" title="Ver promoción"><i class="bi bi-box-arrow-up-right" style="font-size:var(--fs-mini)"></i></a>` : ''}</span>`;
}

// ── Modal De Contado ────────────────────────────────────────────────────────────

export function showModalContado(compra, instituciones, tarjetas, pagosDiferidos, onSaved) {
  // Nota: !!compra?.id (no !!compra) porque un prefill armado desde parámetros de URL
  // (#/compras?desc=...) llega como objeto truthy pero sin id — es un alta, no una edición.
  const isEdit   = !!compra?.id;
  // Vengo de cambiar el tipo en el otro modal (A Plazos) sin guardar todavía —
  // `compra._switchFrom` apunta al doc real que hay que mover al guardar.
  const isSwitch = !!compra?._switchFrom;

  openModal({
    title: isSwitch ? 'Cambiar a De Contado' : (isEdit ? 'Editar Compra' : 'Nueva Compra de Contado'),
    size: 'lg',
    body: `
      <form id="contado-form">
        <input type="hidden" name="msgId" value="${compra?.msgId || ''}">
        <div class="row g-3">
          ${(isEdit || isSwitch) ? `
          <div class="col-12">
            <label class="form-label">Tipo de compra</label>
            <select class="form-select" id="select-tipo-compra">
              <option value="contado" selected>De Contado</option>
              <option value="msi">A Plazos (MSI)</option>
            </select>
          </div>` : ''}
          <div class="col-12">
            <label class="form-label">Descripción *</label>
            <input type="text" class="form-control" name="compra" value="${compra?.compra || ''}" required placeholder="Ej: Amazon — Auriculares">
          </div>
          <div class="col-md-6">
            <label class="form-label">Tarjeta *</label>
            <select class="form-select" name="tarjetaId" required>
              <option value="">— Seleccionar —</option>
              ${buildCardOptions(compra, instituciones, tarjetas, true)}
            </select>
          </div>
          <div class="col-md-6">
            <label class="form-label">Fecha de compra *</label>
            <div class="d-flex align-items-center gap-1">
              <input type="date" class="form-control" style="min-width:0" name="fechaCompra" value="${(compra?.fechaCompra || toISODate(new Date())).slice(0, 10)}" required>
              <button type="button" class="btn-icon" data-toggle-time="fechaCompraTime" title="Registrar hora"><i class="bi bi-clock"></i></button>
              <div class="time-toggle-wrapper" style="display:none">
                <input type="time" class="form-control form-control-sm" name="fechaCompraTime" value="${_hasRealTime(compra?.fechaCompra) ? compra.fechaCompra.slice(11, 16) : ''}">
              </div>
            </div>
          </div>
          <div class="col-12">
            <div class="form-check form-switch mb-1">
              <input class="form-check-input" type="checkbox" id="chk-diferido-contado" name="diferido" value="1" ${compra?.diferido ? 'checked' : ''}>
              <label class="form-check-label" for="chk-diferido-contado">Pagos diferidos</label>
              <small class="text-muted ms-2">El total se irá cubriendo con pagos posteriores</small>
            </div>
          </div>
          <div class="col-12">
            <label class="form-label" id="lbl-total-contado">Total *</label>
            <div class="input-group">
              <span class="input-group-text">$</span>
              <input type="number" class="form-control" name="total" value="${compra?.diferido ? (compra?.totalDiferido || compra?.total || '') : (compra?.total || '')}" required min="0" step="0.01">
            </div>
            <div id="diferido-hint-contado" class="form-text" style="display:${compra?.diferido ? 'block' : 'none'}">
              Este monto total afecta al límite disponible. Los pagos registrados lo reducirán.
            </div>
          </div>
          <div class="col-12">
            <label class="form-label">Enlace de la compra</label>
            <input type="url" class="form-control" name="enlaceCompra" value="${compra?.enlaceCompra || ''}" placeholder="https://...">
          </div>
          ${_fechaEfectivaFields(compra, 'contado')}
          ${bonifFieldsHTML(compra)}
        </div>
      </form>`,
    footer: `
      <button type="button" class="btn btn-secondary btn-sm" data-bs-dismiss="modal">Cancelar</button>
      <button type="button" class="btn btn-primary btn-sm" id="btn-save-contado">${(isEdit || isSwitch) ? 'Guardar' : 'Crear'}</button>`
  });

  wireBonifFields('contado-form', compra, 'contado');
  _wireFechaEfectiva('contado', '#contado-form [name="fechaCompra"]');
  _wireTimeToggle();
  _wireTimePicker();

  const chkDif  = document.getElementById('chk-diferido-contado');
  const hintDif = document.getElementById('diferido-hint-contado');
  chkDif?.addEventListener('change', () => {
    hintDif.style.display = chkDif.checked ? 'block' : 'none';
  });

  document.getElementById('select-tipo-compra')?.addEventListener('change', e => {
    if (e.target.value !== 'msi') return;
    if (isSwitch) {
      // El original ya es A Plazos — volver a él tal cual, sin arrastrar nada del desvío.
      closeModal();
      showModalMsi(compra._original, instituciones, tarjetas, pagosDiferidos, onSaved);
      return;
    }
    const seed = _seedParaOtroTipo('contado-form', compra, 'contado');
    closeModal();
    showModalMsi(seed, instituciones, tarjetas, pagosDiferidos, onSaved);
  });

  document.getElementById('btn-save-contado').addEventListener('click', async () => {
    const form = document.getElementById('contado-form');
    if (!form.checkValidity()) { form.reportValidity(); return; }
    const data = Object.fromEntries(new FormData(form));
    const [tarjetaId, numeroTarjeta] = (data.tarjetaId || '').split('::');
    data.tarjetaId     = tarjetaId;
    data.numeroTarjeta = numeroTarjeta || '';
    const totalVal = Number(data.total);
    if (data.diferido === '1') {
      data.diferido      = true;
      data.totalDiferido = totalVal;
      // total = pending amount; on create/switch = full amount; on edit preserve pending
      data.total = (isEdit || isSwitch) && compra?.diferido ? Number(compra.total) : totalVal;
    } else {
      delete data.diferido;
      data.total = totalVal;
    }
    if (!data.enlaceCompra) delete data.enlaceCompra;
    if (!data.msgId) delete data.msgId;
    data.fechaCompra = _applyTime(data.fechaCompra, data.fechaCompraTime); delete data.fechaCompraTime;
    await saveBonif(data);
    _saveFechaEfectiva(data, 'contado');
    try {
      let savedId;
      if (isSwitch) {
        savedId = await _moverEntreColecciones('contado', compra._switchFrom, data, pagosDiferidos);
      } else if (isEdit) {
        await update('contado', compra.id, data);
        savedId = compra.id;
      } else {
        savedId = await create('contado', data);
      }
      closeModal();
      toast(isSwitch ? 'Compra movida a De Contado' : (isEdit ? 'Compra actualizada' : 'Compra creada'));
      onSaved();
    } catch (e) { toast('Error: ' + e.message, 'danger'); }
  });
}

// ── Cambio de tipo (De Contado ↔ A Plazos) sin perder historial ────────────────

/** Arma un objeto "semilla" con los campos compartidos del form actual, para
 *  precargar el modal del otro tipo cuando el usuario cambia el selector de
 *  Tipo de compra antes de guardar (nada se persiste todavía en este punto). */
function _seedParaOtroTipo(formId, compraActual, coleccionActual) {
  const raw  = Object.fromEntries(new FormData(document.getElementById(formId)));
  const [tarjetaId, numeroTarjeta] = (raw.tarjetaId || '').split('::');
  const esDiferido = raw.diferido === '1';
  const totalForm  = Number(raw.total) || 0;
  // Diferido: el campo Total del form muestra el total ORIGINAL (totalDiferido),
  // no el pendiente — igual criterio que al guardar (btn-save-contado/btn-save-msi).
  // Si ya venía diferido, el pendiente real vive en compraActual.total y hay que
  // preservarlo; si el switch es lo que activa "Pagos diferidos" recién, no hay
  // pendiente previo y el total completo arranca como pendiente (igual que al crear).
  const totalPendiente = esDiferido && compraActual?.diferido
    ? Number(compraActual.total) || 0
    : totalForm;
  const chkFechaEfectiva   = document.getElementById(`chk-fecha-efectiva-${coleccionActual}`);
  const inputFechaEfectiva = document.getElementById(`input-fecha-efectiva-${coleccionActual}`);
  return {
    compra: raw.compra, tarjetaId, numeroTarjeta,
    fechaCompra: _applyTime(raw.fechaCompra, raw.fechaCompraTime),
    enlaceCompra: raw.enlaceCompra || '',
    diferido: esDiferido,
    total: totalPendiente,
    ...(esDiferido ? { totalDiferido: totalForm } : {}),
    bonificacion: compraActual?.bonificacion || null,
    bonificacionId: compraActual?.bonificacionId || null,
    folioOrden: compraActual?.folioOrden || null,
    fechaEfectiva: (chkFechaEfectiva?.checked && inputFechaEfectiva?.value) ? inputFechaEfectiva.value : null,
    _switchFrom: { coleccion: coleccionActual, id: compraActual.id },
    _original: compraActual,
  };
}

/** Mueve un documento de una colección (`contado`/`msi`) a otra conservando el
 *  mismo id — así los `pagosDiferidos` que lo referencian por `compraId` no
 *  quedan huérfanos; solo se les actualiza `compraColeccion`. */
async function _moverEntreColecciones(coleccionNueva, switchFrom, data, pagosDiferidos) {
  const { coleccion: coleccionVieja, id } = switchFrom;
  await upsert(coleccionNueva, id, data);
  await remove(coleccionVieja, id);
  const pagosAfectados = pagosDiferidos.filter(p =>
    p.compraId === id && (p.compraColeccion || 'contado') === coleccionVieja);
  if (pagosAfectados.length) {
    await batchUpdate('pagosDiferidos', pagosAfectados.map(p => ({ id: p.id, data: { compraColeccion: coleccionNueva } })));
  }
  return id;
}

// ── Modal A Plazos ─────────────────────────────────────────────────────────────

export function showModalMsi(msi, instituciones, tarjetas, pagosDiferidos, onSaved) {
  // Nota: !!msi?.id (no !!msi) porque un prefill armado desde parámetros de URL
  // (#/compras?desc=...&tipo=msi) llega como objeto truthy pero sin id — es un alta, no una edición.
  const isEdit   = !!msi?.id;
  // Vengo de cambiar el tipo en el otro modal (De Contado) sin guardar todavía —
  // `msi._switchFrom` apunta al doc real que hay que mover al guardar.
  const isSwitch = !!msi?._switchFrom;

  openModal({
    title: isSwitch ? 'Cambiar a A Plazos (MSI)' : (isEdit ? 'Editar Compra MSI' : 'Nueva Compra MSI'),
    size: 'lg',
    body: `
      <form id="msi-form">
        <input type="hidden" name="msgId" value="${msi?.msgId || ''}">
        <div class="row g-3">
          ${(isEdit || isSwitch) ? `
          <div class="col-12">
            <label class="form-label">Tipo de compra</label>
            <select class="form-select" id="select-tipo-compra">
              <option value="contado">De Contado</option>
              <option value="msi" selected>A Plazos (MSI)</option>
            </select>
          </div>` : ''}
          <div class="col-12">
            <label class="form-label">Descripción *</label>
            <input type="text" class="form-control" name="compra" value="${msi?.compra || ''}" required placeholder="Ej: Amazon — Teclado">
          </div>
          <div class="col-md-6">
            <label class="form-label">Tarjeta *</label>
            <select class="form-select" name="tarjetaId" required>
              <option value="">— Seleccionar —</option>
              ${buildCardOptions(msi, instituciones, tarjetas, true)}
            </select>
          </div>
          <div class="col-md-6">
            <label class="form-label">Fecha de compra *</label>
            <div class="d-flex align-items-center gap-1">
              <input type="date" class="form-control" style="min-width:0" name="fechaCompra" value="${(msi?.fechaCompra || toISODate(new Date())).slice(0, 10)}" required>
              <button type="button" class="btn-icon" data-toggle-time="fechaCompraTime" title="Registrar hora"><i class="bi bi-clock"></i></button>
              <div class="time-toggle-wrapper" style="display:none">
                <input type="time" class="form-control form-control-sm" name="fechaCompraTime" value="${_hasRealTime(msi?.fechaCompra) ? msi.fechaCompra.slice(11, 16) : ''}">
              </div>
            </div>
          </div>
          <div class="col-12">
            <div class="form-check form-switch mb-1">
              <input class="form-check-input" type="checkbox" id="chk-diferido-msi" name="diferido" value="1" ${msi?.diferido ? 'checked' : ''}>
              <label class="form-check-label" for="chk-diferido-msi">Pagos diferidos</label>
              <small class="text-muted ms-2">El total se irá cubriendo con pagos posteriores</small>
            </div>
          </div>
          <div class="col-md-6">
            <label class="form-label">Total de la compra *</label>
            <div class="input-group">
              <span class="input-group-text">$</span>
              <input type="number" class="form-control" name="total" value="${msi?.diferido ? (msi?.totalDiferido || msi?.total || '') : (msi?.total || '')}" required min="0" step="0.01">
            </div>
            <div id="diferido-hint-msi" class="form-text" style="display:${msi?.diferido ? 'block' : 'none'}">
              Este monto total afecta al límite disponible. Los pagos registrados lo reducirán.
            </div>
          </div>
          <div class="col-md-3">
            <label class="form-label">Meses totales *</label>
            <input type="number" class="form-control" name="mesesTotal" value="${msi?.mesesTotal || ''}" required min="1" max="48">
          </div>
          <div class="col-md-3">
            <label class="form-label">Meses pagados</label>
            <input type="number" class="form-control" name="mesesPagados" value="${msi?.mesesPagados || 0}" min="0" id="msi-meses-pagados">
          </div>
          <div class="col-md-6">
            <label class="form-label">Mensualidad *</label>
            <div class="input-group">
              <span class="input-group-text">$</span>
              <input type="number" class="form-control" name="mensualidad" value="${msi?.mensualidad || ''}" required min="0" step="0.01">
            </div>
          </div>
          <div class="col-md-6">
            <label class="form-label">Restante</label>
            <div class="input-group">
              <span class="input-group-text">$</span>
              <input type="number" class="form-control" name="restante" id="msi-restante"
                     value="${msi != null ? (msi.restante != null ? msi.restante : Math.max(0, (Number(msi.total)||0) - (Number(msi.mensualidad)||0) * (Number(msi.mesesPagados)||0))) : ''}"
                     min="0" step="0.01">
            </div>
          </div>
          <div class="col-12">
            <label class="form-label">Enlace de la compra</label>
            <input type="url" class="form-control" name="enlaceCompra" value="${msi?.enlaceCompra || ''}" placeholder="https://...">
          </div>
          ${_fechaEfectivaFields(msi, 'msi')}
          ${bonifFieldsHTML(msi)}
        </div>
      </form>`,
    footer: `
      <button type="button" class="btn btn-secondary btn-sm" data-bs-dismiss="modal">Cancelar</button>
      <button type="button" class="btn btn-primary btn-sm" id="btn-save-msi">${(isEdit || isSwitch) ? 'Guardar' : 'Crear'}</button>`
  });

  wireBonifFields('msi-form', msi, 'msi');
  _wireFechaEfectiva('msi', '#msi-form [name="fechaCompra"]');
  _wireTimeToggle();
  _wireTimePicker();

  const chkDifMsi  = document.getElementById('chk-diferido-msi');
  const hintDifMsi = document.getElementById('diferido-hint-msi');
  chkDifMsi?.addEventListener('change', () => {
    hintDifMsi.style.display = chkDifMsi.checked ? 'block' : 'none';
  });

  document.getElementById('select-tipo-compra')?.addEventListener('change', e => {
    if (e.target.value !== 'contado') return;
    if (isSwitch) {
      // El original ya es De Contado — volver a él tal cual, sin arrastrar nada del desvío.
      closeModal();
      showModalContado(msi._original, instituciones, tarjetas, pagosDiferidos, onSaved);
      return;
    }
    const seed = _seedParaOtroTipo('msi-form', msi, 'msi');
    closeModal();
    showModalContado(seed, instituciones, tarjetas, pagosDiferidos, onSaved);
  });

  const _recalcMsi = () => {
    const total    = Number(document.querySelector('#msi-form [name=total]').value)    || 0;
    const meses    = Number(document.querySelector('#msi-form [name=mesesTotal]').value) || 0;
    const mens     = Number(document.querySelector('#msi-form [name=mensualidad]').value) || 0;
    const pagados  = Number(document.querySelector('#msi-form [name=mesesPagados]').value) || 0;
    if (total > 0 && meses > 0)
      document.querySelector('#msi-form [name=mensualidad]').value = (total / meses).toFixed(2);
    const mensUsada = Number(document.querySelector('#msi-form [name=mensualidad]').value) || 0;
    document.getElementById('msi-restante').value = Math.max(0, total - mensUsada * pagados).toFixed(2);
  };
  ['total', 'mesesTotal'].forEach(name => {
    document.querySelector(`#msi-form [name="${name}"]`).addEventListener('input', _recalcMsi);
  });
  ['mensualidad', 'mesesPagados'].forEach(name => {
    document.querySelector(`#msi-form [name="${name}"]`).addEventListener('input', () => {
      const total   = Number(document.querySelector('#msi-form [name=total]').value) || 0;
      const mens    = Number(document.querySelector('#msi-form [name=mensualidad]').value) || 0;
      const pagados = Number(document.querySelector('#msi-form [name=mesesPagados]').value) || 0;
      document.getElementById('msi-restante').value = Math.max(0, total - mens * pagados).toFixed(2);
    });
  });

  document.getElementById('btn-save-msi').addEventListener('click', async () => {
    const form = document.getElementById('msi-form');
    if (!form.checkValidity()) { form.reportValidity(); return; }
    const data = Object.fromEntries(new FormData(form));
    const [tarjetaId, numeroTarjeta] = (data.tarjetaId || '').split('::');
    data.tarjetaId     = tarjetaId;
    data.numeroTarjeta = numeroTarjeta || '';
    const totalVal     = Number(data.total);
    data.mensualidad   = Number(data.mensualidad);
    data.mesesTotal    = Number(data.mesesTotal);
    data.mesesPagados  = Number(data.mesesPagados);
    if (data.diferido === '1') {
      data.diferido      = true;
      data.totalDiferido = totalVal;
      data.total         = (isEdit || isSwitch) && msi?.diferido ? Number(msi.total) : totalVal;
    } else {
      delete data.diferido;
      data.total = totalVal;
    }
    data.restante      = data.restante !== '' ? r2(Number(data.restante)) : r2(Math.max(0, data.total - data.mensualidad * data.mesesPagados));
    if (!data.enlaceCompra) delete data.enlaceCompra;
    if (!data.msgId) delete data.msgId;
    data.fechaCompra = _applyTime(data.fechaCompra, data.fechaCompraTime); delete data.fechaCompraTime;
    await saveBonif(data);
    _saveFechaEfectiva(data, 'msi');
    try {
      let savedId;
      if (isSwitch) {
        savedId = await _moverEntreColecciones('msi', msi._switchFrom, data, pagosDiferidos);
      } else if (isEdit) {
        await update('msi', msi.id, data);
        savedId = msi.id;
      } else {
        savedId = await create('msi', data);
      }
      closeModal();
      toast(isSwitch ? 'Compra movida a A Plazos' : (isEdit ? 'MSI actualizado' : 'Compra MSI creada'));

      const sugerirLiquidar = data.mesesPagados === data.mesesTotal && !msi?.liquidado;
      if (sugerirLiquidar) {
        setTimeout(() => {
          if (confirm(`"${data.compra}" tiene todos sus meses pagados.\n¿Marcarla como completada?`)) {
            const fechaLiquidacion = toISODate(new Date());
            update('msi', savedId, { liquidado: true, mesesPagados: data.mesesTotal, restante: 0, fechaLiquidacion })
              .then(() => { toast('Compra completada'); onSaved(); })
              .catch(err => { toast('Error: ' + err.message, 'danger'); onSaved(); });
          } else {
            onSaved();
          }
        }, 300);
      } else {
        onSaved();
      }
    } catch (e) { toast('Error: ' + e.message, 'danger'); }
  });
}

// ── Helpers de fecha para Gastos Fijos ─────────────────────────────────────────

function _sigHabil(date, festivosMX) {
  const festSet = new Set(festivosMX.map(f => f.fecha));
  const d = new Date(date);
  while (d.getDay() === 0 || d.getDay() === 6 || festSet.has(toISODate(d))) {
    d.setDate(d.getDate() + 1);
  }
  return d;
}

function calcularFechaGastoMes(gasto, year, month, festivosMX) {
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
      if (d.getDay() === jsDay) {
        count++;
        if (count === gasto.semanaDelMes) return _sigHabil(new Date(d), festivosMX);
      }
      d.setDate(d.getDate() + 1);
    }
    return null;
  }

  if (gasto.diasIntervalo && gasto.fechaInicio) {
    const inicio     = new Date(gasto.fechaInicio + 'T12:00:00');
    const monthStart = new Date(year, month, 1);
    const monthEnd   = new Date(year, month + 1, 0, 23, 59, 59);
    const diffDays   = Math.ceil((monthStart - inicio) / 86400000);
    const n          = Math.ceil(diffDays / gasto.diasIntervalo);
    for (let i = Math.max(0, n - 1); i <= n + 2; i++) {
      const d = new Date(inicio);
      d.setDate(d.getDate() + i * gasto.diasIntervalo);
      if (d >= monthStart && d <= monthEnd) return _sigHabil(d, festivosMX);
    }
    return null;
  }

  if (gasto.diaCobro) {
    const day = parseInt(gasto.diaCobro, 10);
    if (!isNaN(day) && day >= 1 && day <= 31) {
      const maxDay = new Date(year, month + 1, 0).getDate();
      return new Date(year, month, Math.min(day, maxDay));
    }
  }

  return null;
}

// ── Modal Confirmar Gasto Fijo ──────────────────────────────────────────────────

export function showModalConfirmarGasto(pendiente, instituciones, tarjetas, onSaved) {
  // Solo se puede cambiar a otra tarjeta del mismo tipo (Débito/Crédito) que
  // la configurada en el gasto fijo (/fijos) — cambiar de tipo cambiaría el
  // criterio de disponibilidad (gastoFijoDisponible) y no tiene sentido aquí.
  const tipoOriginal = tarjetas.find(t => t.id === pendiente.tarjetaId)?.tipo;
  const cardPool = tipoOriginal ? tarjetas.filter(t => t.tipo === tipoOriginal) : tarjetas;

  openModal({
    title: 'Confirmar Gasto Fijo',
    body: `
      <form id="confirmar-gasto-form">
        <div class="row g-3">
          <div class="col-12">
            <label class="form-label">Nombre</label>
            <input type="text" class="form-control" value="${pendiente.nombre}" disabled>
          </div>
          <div class="col-12">
            <label class="form-label">Tarjeta</label>
            <select class="form-select" name="tarjetaId">
              <option value="">— Seleccionar —</option>
              ${buildCardOptions(pendiente, instituciones, cardPool, false)}
            </select>
          </div>
          <div class="col-md-6">
            <label class="form-label">Forma de Pago</label>
            <input type="text" class="form-control" value="${FORMA_PAGO[pendiente.formaPago] || '—'}" disabled>
          </div>
          <div class="col-md-6">
            <label class="form-label">Fecha de Pago *</label>
            <input type="date" class="form-control" name="fechaPago" value="${(pendiente.fechaPago || '').slice(0, 10)}" required>
          </div>
          <div class="col-12">
            <label class="form-label">Importe *</label>
            <div class="input-group">
              <span class="input-group-text">$</span>
              <input type="number" class="form-control" name="importe" value="${pendiente.importe || ''}" required min="0" step="0.01">
            </div>
          </div>
        </div>
      </form>`,
    footer: `
      <button type="button" class="btn btn-secondary btn-sm" data-bs-dismiss="modal">Cancelar</button>
      <button type="button" class="btn btn-primary btn-sm" id="btn-save-confirmar">Confirmar y Registrar</button>`
  });

  document.getElementById('btn-save-confirmar').addEventListener('click', async () => {
    const form = document.getElementById('confirmar-gasto-form');
    if (!form.checkValidity()) { form.reportValidity(); return; }
    const data = Object.fromEntries(new FormData(form));
    const [tarjetaId, numeroTarjeta] = (data.tarjetaId || '').split('::');
    data.tarjetaId     = tarjetaId;
    data.numeroTarjeta = numeroTarjeta || '';
    data.importe = Number(data.importe);
    data.estado  = 'registrado';
    if (data.fechaPago?.length === 10) data.fechaPago = _addTime(data.fechaPago);
    try {
      if (pendiente.id) {
        await update('gastos', pendiente.id, data);
      } else {
        // Confirmación anticipada: todavía no existe el doc en Firestore.
        // Nombre y forma de pago no son editables en este modal — se toman
        // del gasto fijo original, no del form.
        await create('gastos', {
          tipo: 'gastaFijo', mes: pendiente.mes, gastaFijoId: pendiente.gastaFijoId,
          nombre: pendiente.nombre, formaPago: pendiente.formaPago || '',
          ...data,
        });
      }
      closeModal();
      toast('Gasto registrado');
      onSaved();
    } catch (e) { toast('Error: ' + e.message, 'danger'); }
  });
}

// ── Modal Nuevo Gasto Manual ────────────────────────────────────────────────────

function showModalNuevoGasto(gasto, instituciones, tarjetas, onSaved) {
  const isEdit     = !!gasto;
  const esFijo     = !!(gasto?.gastaFijoId || gasto?.tipo === 'gastaFijo');
  const cardPool   = esFijo ? tarjetas : tarjetas.filter(t => t.tipo === 'debito');
  const cardOpts   = buildCardOptions(
    gasto ? { tarjetaId: gasto.tarjetaId, numeroTarjeta: gasto.numeroTarjeta } : null,
    instituciones,
    cardPool,
    false
  );

  openModal({
    title: isEdit ? 'Editar Gasto' : 'Nuevo Gasto Manual',
    body: `
      <form id="nuevo-gasto-form">
        <div class="row g-3">
          <div class="col-12">
            <label class="form-label">Nombre *</label>
            <input type="text" class="form-control" name="nombre" value="${gasto?.nombre || ''}" required placeholder="Ej: Retiro Banorte">
          </div>
          <div class="col-md-6">
            <label class="form-label">Tarjeta${esFijo ? '' : ' (débito)'} *</label>
            <select class="form-select" name="tarjetaId" required>
              <option value="">— Seleccionar —</option>
              ${cardOpts}
            </select>
          </div>
          <div class="col-md-6">
            <label class="form-label">Forma de Pago *</label>
            <select class="form-select" name="formaPago" required>
              <option value="">— Seleccionar —</option>
              <option value="automatico"    ${gasto?.formaPago === 'automatico'    ? 'selected' : ''}>Pago Automático</option>
              <option value="retiro"        ${gasto?.formaPago === 'retiro'        ? 'selected' : ''}>Retiro</option>
              <option value="transferencia" ${gasto?.formaPago === 'transferencia' ? 'selected' : ''}>Transferencia</option>
            </select>
          </div>
          <div class="col-12">
            <label class="form-label">Fecha de Pago *</label>
            <div class="d-flex align-items-center gap-1">
              <input type="date" class="form-control" style="min-width:0" name="fechaPago" value="${(gasto?.fechaPago || toISODate(new Date())).slice(0, 10)}" required>
              <button type="button" class="btn-icon" data-toggle-time="fechaPagoTime" title="Registrar hora"><i class="bi bi-clock"></i></button>
              <div class="time-toggle-wrapper" style="display:none">
                <input type="time" class="form-control form-control-sm" name="fechaPagoTime" value="${_hasRealTime(gasto?.fechaPago) ? gasto.fechaPago.slice(11, 16) : ''}">
              </div>
            </div>
          </div>
          <div class="col-md-6">
            <label class="form-label">Importe *</label>
            <div class="input-group">
              <span class="input-group-text">$</span>
              <input type="number" class="form-control" name="importe" value="${gasto?.importe || ''}" required min="0" step="0.01">
            </div>
          </div>
        </div>
      </form>`,
    footer: `
      <button type="button" class="btn btn-secondary btn-sm" data-bs-dismiss="modal">Cancelar</button>
      <button type="button" class="btn btn-primary btn-sm" id="btn-save-nuevo-gasto">${isEdit ? 'Guardar' : 'Registrar'}</button>`
  });

  _wireTimeToggle();
  _wireTimePicker();

  document.getElementById('btn-save-nuevo-gasto').addEventListener('click', async () => {
    const form = document.getElementById('nuevo-gasto-form');
    if (!form.checkValidity()) { form.reportValidity(); return; }
    const data = Object.fromEntries(new FormData(form));
    const [tarjetaId, numeroTarjeta] = (data.tarjetaId || '').split('::');
    data.tarjetaId     = tarjetaId;
    data.numeroTarjeta = numeroTarjeta || '';
    data.importe       = Number(data.importe);
    data.tipo          = 'manual';
    data.estado        = 'registrado';
    data.fechaPago = _applyTime(data.fechaPago, data.fechaPagoTime); delete data.fechaPagoTime;
    data.mes           = (data.fechaPago || '').slice(0, 7) || (gasto?.mes || toISODate(new Date()).slice(0, 7));
    if (!data.numeroTarjeta) delete data.numeroTarjeta;
    try {
      if (isEdit) await update('gastos', gasto.id, data);
      else        await create('gastos', data);
      closeModal();
      toast(isEdit ? 'Gasto actualizado' : 'Gasto registrado');
      onSaved();
    } catch (e) { toast('Error: ' + e.message, 'danger'); }
  });
}

// ── Helpers de navegación de mes ───────────────────────────────────────────────

function _mesAnterior(mes) {
  const [y, m] = mes.split('-').map(Number);
  return toISODate(new Date(y, m - 2, 1)).slice(0, 7);
}

function _mesSiguiente(mes) {
  const [y, m] = mes.split('-').map(Number);
  return toISODate(new Date(y, m, 1)).slice(0, 7);
}

function _labelMes(mes) {
  const [y, m] = mes.split('-').map(Number);
  return new Date(y, m - 1, 1).toLocaleDateString('es-MX', { month: 'long', year: 'numeric' });
}

// ── Modal Registrar Pago Diferido ──────────────────────────────────────────────

function _showModalCredito(compra, coleccion, creditosTarjeta, onSaved) {
  if (!compra) return;
  const creditos = creditosTarjeta
    .filter(cr => cr.compraId === compra.id)
    .sort((a, b) => (b.fecha || '').localeCompare(a.fecha || ''));

  const renderLista = () => creditos.length ? `
    <div class="table-wrapper mb-3">
      <table class="table table-sm mb-0">
        <thead><tr><th>Fecha</th><th>Origen</th><th class="text-end">Monto</th><th>Aplica</th><th>Nota</th><th></th></tr></thead>
        <tbody>
          ${creditos.map(cr => `<tr>
            <td style="white-space:nowrap">${fmtDate(cr.fecha)}</td>
            <td>${ORIGEN_CREDITO_LABEL[cr.origen] || cr.origen || '—'}</td>
            <td class="text-end text-success fw-semibold" style="white-space:nowrap">${currency(Number(cr.monto) || 0)}</td>
            <td style="white-space:nowrap">${cr.modo === 'pago' ? 'Al pago' : 'Por corte'}</td>
            <td style="font-size:0.8rem;color:var(--text-muted)">${cr.nota || ''}</td>
            <td style="white-space:nowrap">
              <button class="btn-icon btn-edit-credito-compra" data-id="${cr.id}" title="Editar"><i class="bi bi-pencil"></i></button>
              <button class="btn-icon danger btn-del-credito-compra" data-id="${cr.id}" title="Eliminar"><i class="bi bi-trash3"></i></button>
            </td>
          </tr>`).join('')}
        </tbody>
      </table>
    </div>` : `<p class="text-muted mb-3">Sin saldo a favor registrado para esta compra.</p>`;

  openModal({
    title: `Saldo a favor — ${compra.compra}`,
    size: 'lg',
    body: `
      <div id="creditos-compra-lista">${renderLista()}</div>
      <hr>
      <form id="credito-compra-form">
        <div class="row g-2 align-items-end">
          <div class="col-sm-4">
            <label class="form-label small">Fecha *</label>
            <input type="date" class="form-control form-control-sm" name="fecha" value="${toISODate(new Date())}" required>
          </div>
          <div class="col-sm-3">
            <label class="form-label small">Monto *</label>
            <input type="number" class="form-control form-control-sm" name="monto" min="0.01" step="0.01" required>
          </div>
          <div class="col-sm-5">
            <label class="form-label small">Origen *</label>
            <select class="form-select form-select-sm" name="origen" required>
              <option value="cancelacion">Cancelación de compra</option>
              <option value="bonificacion">Bonificación</option>
              <option value="conversionMsi">Conversión a MSI</option>
              <option value="otro">Otro</option>
            </select>
          </div>
          <div class="col-sm-5">
            <label class="form-label small">Cómo se aplica</label>
            <select class="form-select form-select-sm" name="modo">
              <option value="corte">Por corte — lo posterior al corte va al pago siguiente; el sobrante se arrastra</option>
              <option value="pago">Al pago del mes — reduce el próximo pago aunque sea posterior al corte; sin arrastre</option>
            </select>
          </div>
          <div class="col-sm-7">
            <label class="form-label small">Nota</label>
            <input type="text" class="form-control form-control-sm" name="nota" placeholder="Opcional">
          </div>
        </div>
      </form>`,
    footer: `
      <button type="button" class="btn btn-secondary btn-sm" data-bs-dismiss="modal">Cerrar</button>
      <button type="button" class="btn btn-outline-secondary btn-sm d-none" id="btn-cancel-edit-credito-compra">Cancelar edición</button>
      <button type="button" class="btn btn-primary btn-sm" id="btn-add-credito-compra">
        <i class="bi bi-plus-lg me-1"></i>Agregar saldo a favor</button>`,
  });

  // Edición: la fila elegida llena el mismo formulario y el botón pasa a "Guardar cambios"
  let editando = null;
  const btnGuardar  = document.getElementById('btn-add-credito-compra');
  const btnCancelar = document.getElementById('btn-cancel-edit-credito-compra');
  const salirDeEdicion = () => {
    editando = null;
    document.getElementById('credito-compra-form').reset();
    btnGuardar.innerHTML = '<i class="bi bi-plus-lg me-1"></i>Agregar saldo a favor';
    btnCancelar.classList.add('d-none');
  };
  btnCancelar.addEventListener('click', salirDeEdicion);
  document.querySelectorAll('.btn-edit-credito-compra').forEach(btn =>
    btn.addEventListener('click', () => {
      const cr = creditos.find(x => x.id === btn.dataset.id);
      if (!cr) return;
      editando = cr;
      const f = document.getElementById('credito-compra-form');
      f.fecha.value  = String(cr.fecha || '').slice(0, 10);
      f.monto.value  = cr.monto;
      f.origen.value = cr.origen || 'otro';
      f.modo.value   = cr.modo === 'pago' ? 'pago' : 'corte';
      f.nota.value   = cr.nota || '';
      btnGuardar.innerHTML = '<i class="bi bi-check-lg me-1"></i>Guardar cambios';
      btnCancelar.classList.remove('d-none');
      f.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }));

  document.querySelectorAll('.btn-del-credito-compra').forEach(btn =>
    btn.addEventListener('click', async () => {
      if (!confirmDelete('este crédito')) return;
      await remove('creditosTarjeta', btn.dataset.id);
      const idx = creditosTarjeta.findIndex(x => x.id === btn.dataset.id);
      if (idx >= 0) creditosTarjeta.splice(idx, 1);
      toast('Saldo a favor eliminado');
      closeModal();
      onSaved();
    }));

  document.getElementById('btn-add-credito-compra').addEventListener('click', async () => {
    const form = document.getElementById('credito-compra-form');
    if (!form.checkValidity()) { form.reportValidity(); return; }
    const raw = Object.fromEntries(new FormData(form));
    const data = {
      tarjetaId:       compra.tarjetaId,
      compraId:        compra.id,
      compraColeccion: coleccion,
      fecha:           _addTime(raw.fecha),
      monto:           Number(raw.monto),
      origen:          raw.origen,
    };
    if (raw.modo === 'pago') data.modo = 'pago'; // 'corte' es el default, no se guarda
    if (raw.nota) data.nota = raw.nota;

    try {
      if (editando) {
        // Se conserva la hora original si la fecha no cambió
        const mismaFecha = String(editando.fecha || '').slice(0, 10) === raw.fecha;
        const cambios = {
          fecha:  mismaFecha ? editando.fecha : data.fecha,
          monto:  data.monto,
          origen: data.origen,
          modo:   raw.modo === 'pago' ? 'pago' : 'corte',
          nota:   raw.nota || '',
        };
        await update('creditosTarjeta', editando.id, cambios);
        Object.assign(editando, cambios); // la lista en memoria es la que lee el resto de la app
        toast('Saldo a favor actualizado');
        closeModal();
        onSaved();
        return;
      }
      const id = await create('creditosTarjeta', data);
      creditosTarjeta.push({ id, ...data });
      toast('Saldo a favor agregado');
      closeModal();
      onSaved();
    } catch (e) { toast('Error: ' + e.message, 'danger'); }
  });
}

/**
 * Recalcula desde cero el total pendiente de una compra diferida
 * (totalDiferido − todos los pagos registrados actualmente), en vez de ir
 * sumando/restando el campo guardado incrementalmente en cada alta, edición o
 * baja de un pago — eso acumula residuos de redondeo entre operaciones (bug
 * real: una compra con todos sus pagos registrados quedaba con $0.03 de
 * "pendiente" aunque la UI ya la marcara como completa). `pagosDiferidos`
 * debe venir ya actualizado (el pago agregado/editado/quitado) al llamar esto.
 */
function _recalcTotalDiferido(compra, pagosDiferidos) {
  const totalOrig   = Number(compra.totalDiferido ?? compra.total) || 0;
  const registrado  = pagosDiferidos
    .filter(p => p.compraId === compra.id)
    .reduce((s, p) => s + (Number(p.monto) || 0), 0);
  return r2(Math.max(0, totalOrig - registrado));
}

function _showModalPagoDiferido(pago, compra, coleccion, pagosDiferidos, onSaved) {
  if (!compra) return;
  const isEdit = !!pago;
  const mesesTotal      = Number(compra.mesesTotal) || 0;
  const pagosExistentes = pagosDiferidos.filter(p => p.compraId === compra.id && (!isEdit || p.id !== pago.id));
  const yaRegistrado    = pagosExistentes.reduce((s, p) => s + (Number(p.monto) || 0), 0);
  const pendiente       = Number(compra.totalDiferido || (compra.total + (isEdit ? Number(pago.monto) : 0))) - yaRegistrado;
  const montoInicial    = Number(pago?.monto) || 0;
  const mensInit        = pago?.mensualidad != null
    ? Number(pago.mensualidad)
    : (mesesTotal > 0 ? montoInicial / mesesTotal : 0);
  const restInit        = pago?.restante != null
    ? Number(pago.restante)
    : montoInicial;

  const isContado = coleccion === 'contado';

  openModal({
    title: isEdit ? 'Editar Pago' : `Registrar Pago — ${compra.compra}`,
    body: `
      <form id="pago-dif-form">
        <div class="row g-3">
          <div class="col-12">
            <div class="alert alert-info py-2 mb-0" style="font-size:0.85rem">
              <strong>Pendiente por registrar:</strong> ${currency(Math.max(0, pendiente))}
            </div>
          </div>
          <div class="col-md-6" id="pd-fecha-col">
            <label class="form-label">Fecha de pago *</label>
            <div class="d-flex align-items-center gap-1">
              <input type="date" class="form-control" style="min-width:0" name="fecha" value="${(pago?.fecha || toISODate(new Date())).slice(0, 10)}" required>
              <button type="button" class="btn-icon" data-toggle-time="fechaTime" title="Registrar hora"><i class="bi bi-clock"></i></button>
              <div class="time-toggle-wrapper" style="display:none">
                <input type="time" class="form-control form-control-sm" name="fechaTime" value="${_hasRealTime(pago?.fecha) ? pago.fecha.slice(11, 16) : ''}">
              </div>
            </div>
          </div>
          <div class="col-md-6" id="pd-monto-col">
            <label class="form-label">Monto *</label>
            <div class="input-group">
              <span class="input-group-text">$</span>
              <input type="number" class="form-control" id="pd-monto" name="monto" value="${isEdit ? (montoInicial || '') : Math.max(0, pendiente).toFixed(2)}"
                required min="0.01" step="0.01" max="${pendiente.toFixed(2)}" placeholder="0.00">
            </div>
          </div>
          ${!isContado ? `
          <div class="col-md-6">
            <label class="form-label">Mensualidad</label>
            <div class="input-group">
              <span class="input-group-text">$</span>
              <input type="number" class="form-control" id="pd-mensualidad" name="mensualidad"
                value="${mensInit ? mensInit.toFixed(2) : ''}" min="0" step="0.01" placeholder="0.00">
              <button type="button" class="btn btn-outline-secondary" id="pd-btn-recalc" title="Recalcular mensualidad">↺</button>
            </div>
          </div>
          <div class="col-md-6">
            <label class="form-label">Restante</label>
            <div class="input-group">
              <span class="input-group-text">$</span>
              <input type="number" class="form-control" id="pd-restante" name="restante"
                value="${restInit ? restInit.toFixed(2) : ''}" min="0" step="0.01" placeholder="0.00">
            </div>
          </div>` : ''}
        </div>
      </form>`,
    footer: `
      <button type="button" class="btn btn-secondary btn-sm" data-bs-dismiss="modal">Cancelar</button>
      <button type="button" class="btn btn-primary btn-sm" id="btn-save-pago-dif">${isEdit ? 'Guardar' : 'Registrar'}</button>`
  });

  const montoEl = document.getElementById('pd-monto');
  const mensEl  = document.getElementById('pd-mensualidad');
  const restEl  = document.getElementById('pd-restante');

  const _recalcMens = () => {
    const mt = Number(montoEl?.value) || 0;
    if (mensEl && mesesTotal > 0) mensEl.value = (mt / mesesTotal).toFixed(2);
    if (restEl) restEl.value = mt.toFixed(2);
  };

  _wireTimeToggle();
  _wireTimePicker();

  const _pdAdjustCols = (on) => {
    const fechaCol = document.getElementById('pd-fecha-col');
    const montoCol = document.getElementById('pd-monto-col');
    if (!fechaCol || !montoCol) return;
    fechaCol.classList.toggle('col-md-8', on);
    fechaCol.classList.toggle('col-md-6', !on);
    montoCol.classList.toggle('col-md-4', on);
    montoCol.classList.toggle('col-md-6', !on);
  };
  _pdAdjustCols(false);
  document.querySelector('[data-toggle-time="fechaTime"]')
    ?.addEventListener('click', () => {
      const on = document.querySelector('[name="fechaTime"]')
        ?.closest('.time-toggle-wrapper')?.style.display !== 'none';
      _pdAdjustCols(on);
    });

  if (!isEdit) _recalcMens();
  montoEl?.addEventListener('input', _recalcMens);
  document.getElementById('pd-btn-recalc')?.addEventListener('click', _recalcMens);

  document.getElementById('btn-save-pago-dif').addEventListener('click', async () => {
    const form = document.getElementById('pago-dif-form');
    if (!form.checkValidity()) { form.reportValidity(); return; }
    const data = Object.fromEntries(new FormData(form));
    data.monto = Number(data.monto);
    const newMensualidad = (data.mensualidad != null && data.mensualidad !== '') ? Number(data.mensualidad) : null;
    const newRestante    = (data.restante    != null && data.restante    !== '') ? Number(data.restante)    : null;
    if (data.monto <= 0) { toast('El monto debe ser mayor a 0', 'warning'); return; }
    if (data.monto > pendiente + 0.01) { toast('El monto supera el pendiente', 'warning'); return; }
    if (newRestante != null && newRestante > data.monto + 0.005) { toast('El restante no puede ser mayor al monto', 'warning'); return; }
    data.fecha = _applyTime(data.fecha, data.fechaTime); delete data.fechaTime;

    try {
      if (isEdit) {
        const upd = { fecha: data.fecha, monto: data.monto };
        if (newMensualidad != null) upd.mensualidad = newMensualidad;
        if (newRestante    != null) upd.restante    = newRestante;
        await update('pagosDiferidos', pago.id, upd);
        const idx = pagosDiferidos.findIndex(x => x.id === pago.id);
        if (idx >= 0) Object.assign(pagosDiferidos[idx], upd);
        compra.total = _recalcTotalDiferido(compra, pagosDiferidos);
        await update(coleccion, compra.id, { total: compra.total });
      } else {
        const newPago = {
          compraId: compra.id,
          compraColeccion: coleccion,
          tarjetaId: compra.tarjetaId,
          fecha: data.fecha,
          monto: data.monto
        };
        if (newMensualidad != null) newPago.mensualidad = newMensualidad;
        if (newRestante    != null) newPago.restante    = newRestante;
        const id = await create('pagosDiferidos', newPago);
        pagosDiferidos.push({ ...newPago, id });
        compra.total = _recalcTotalDiferido(compra, pagosDiferidos);
        await update(coleccion, compra.id, { total: compra.total });
      }
      closeModal();
      toast(isEdit ? 'Pago actualizado' : 'Pago registrado');
      onSaved();
    } catch (e) { toast('Error: ' + e.message, 'danger'); }
  });
}

// ── Modal Editar Plan de Pago Diferido (meses, mensualidad, restante) ──────────

function _showModalEditPagoPlan(pago, compra, pagosDiferidos, onSaved) {
  if (!pago || !compra) return;
  const mesesTotal         = Number(compra.mesesTotal) || 0;
  const mensualidadDefault = Number(compra.mensualidad) || 0;
  const mesesPagados       = Number(pago.mesesPagados) || 0;
  const montoOrig          = Number(pago.monto) || 0;
  const mensualidad        = Number(pago.mensualidad != null ? pago.mensualidad : mensualidadDefault) || 0;
  const restante           = pago.restante != null
    ? Number(pago.restante)
    : Math.max(0, montoOrig - mensualidad * mesesPagados);
  // Max monto = saldo pendiente de la compra + lo que ya tiene este pago
  const maxMonto = (Number(compra.total) || 0) + montoOrig;

  openModal({
    title: `Plan de Pago — ${fmtDate(pago.fecha)}`,
    body: `
      <form id="pago-plan-form">
        <div class="row g-3">
          <div class="col-12">
            <div class="alert alert-info py-2 mb-0" style="font-size:0.85rem">
              ${mesesTotal} meses · Disponible para reasignar: <strong>${currency(maxMonto)}</strong>
            </div>
          </div>
          <div class="col-md-6" id="pp-fecha-col">
            <label class="form-label">Fecha de pago</label>
            <div class="d-flex align-items-center gap-1">
              <input type="date" class="form-control" style="min-width:0" name="fecha" id="pp-fecha"
                value="${(pago.fecha || '').slice(0, 10)}" required>
              <button type="button" class="btn-icon" data-toggle-time="fechaTime" title="Registrar hora"><i class="bi bi-clock"></i></button>
              <div class="time-toggle-wrapper" style="display:none">
                <input type="time" class="form-control form-control-sm" name="fechaTime"
                  value="${_hasRealTime(pago.fecha) ? pago.fecha.slice(11, 16) : ''}">
              </div>
            </div>
          </div>
          <div class="col-md-6" id="pp-monto-col">
            <label class="form-label">Total pago</label>
            <div class="input-group">
              <span class="input-group-text">$</span>
              <input type="number" class="form-control" name="monto" id="pp-monto"
                value="${montoOrig.toFixed(2)}" min="0.01" max="${maxMonto.toFixed(2)}" step="0.01">
            </div>
          </div>
          <div class="col-md-6">
            <label class="form-label">Meses pagados</label>
            <input type="number" class="form-control" name="mesesPagados" id="pp-meses-pagados"
              value="${mesesPagados}" min="0" max="${mesesTotal}">
          </div>
          <div class="col-md-6">
            <label class="form-label">Mensualidad</label>
            <div class="input-group">
              <span class="input-group-text">$</span>
              <input type="number" class="form-control" name="mensualidad" id="pp-mensualidad"
                value="${mensualidad.toFixed(2)}" min="0" step="0.01">
              <button type="button" class="btn btn-outline-secondary" id="btn-recalc-mens" title="Recalcular mensualidad">↺</button>
            </div>
          </div>
          <div class="col-md-6">
            <label class="form-label">Restante</label>
            <div class="input-group">
              <span class="input-group-text">$</span>
              <input type="number" class="form-control" name="restante" id="pp-restante"
                value="${restante.toFixed(2)}" min="0" step="0.01">
            </div>
          </div>
        </div>
      </form>`,
    footer: `
      <button type="button" class="btn btn-secondary btn-sm" data-bs-dismiss="modal">Cancelar</button>
      <button type="button" class="btn btn-primary btn-sm" id="btn-save-pago-plan">Guardar</button>`
  });

  _wireTimeToggle();
  _wireTimePicker();

  const _ppAdjustCols = (on) => {
    const fechaCol = document.getElementById('pp-fecha-col');
    const montoCol = document.getElementById('pp-monto-col');
    if (!fechaCol || !montoCol) return;
    fechaCol.classList.toggle('col-md-8', on);
    fechaCol.classList.toggle('col-md-6', !on);
    montoCol.classList.toggle('col-md-4', on);
    montoCol.classList.toggle('col-md-6', !on);
  };
  _ppAdjustCols(false);
  document.querySelector('[data-toggle-time="fechaTime"]')
    ?.addEventListener('click', () => {
      const on = document.querySelector('[name="fechaTime"]')
        ?.closest('.time-toggle-wrapper')?.style.display !== 'none';
      _ppAdjustCols(on);
    });

  const montoEl = document.getElementById('pp-monto');
  const mesesEl = document.getElementById('pp-meses-pagados');
  const mensEl  = document.getElementById('pp-mensualidad');
  const restEl  = document.getElementById('pp-restante');

  const _recalcRestante = () => {
    const mt = Number(montoEl?.value) || 0;
    const mp = Number(mesesEl?.value) || 0;
    const mn = Number(mensEl?.value) || 0;
    if (restEl) restEl.value = Math.max(0, mt - mn * mp).toFixed(2);
  };

  document.getElementById('btn-recalc-mens')?.addEventListener('click', () => {
    const mt = Number(montoEl?.value) || 0;
    if (mensEl && mesesTotal > 0) mensEl.value = (mt / mesesTotal).toFixed(2);
    _recalcRestante();
  });

  montoEl?.addEventListener('input', _recalcRestante);
  mesesEl?.addEventListener('input', _recalcRestante);
  mensEl?.addEventListener('input', _recalcRestante);

  document.getElementById('btn-save-pago-plan').addEventListener('click', async () => {
    const form = document.getElementById('pago-plan-form');
    if (!form.checkValidity()) { form.reportValidity(); return; }
    const data       = Object.fromEntries(new FormData(form));
    const newMonto   = Number(data.monto);
    const newRestante = Number(data.restante);

    if (newRestante > newMonto + 0.005) {
      toast('El restante no puede ser mayor al total del pago', 'danger'); return;
    }
    if (newMonto > maxMonto + 0.005) {
      toast(`El total no puede ser mayor a ${currency(maxMonto)}`, 'danger'); return;
    }

    const newFecha = _applyTime(data.fecha, data.fechaTime);
    delete data.fechaTime;
    const updates = {
      fecha:        newFecha,
      monto:        newMonto,
      mesesPagados: Number(data.mesesPagados),
      mensualidad:  Number(data.mensualidad),
      restante:     newRestante
    };
    try {
      await update('pagosDiferidos', pago.id, updates);
      Object.assign(pago, updates);
      const idx = pagosDiferidos.findIndex(x => x.id === pago.id);
      if (idx >= 0) Object.assign(pagosDiferidos[idx], updates);
      if (Math.abs(newMonto - montoOrig) > 0.005) {
        compra.total = _recalcTotalDiferido(compra, pagosDiferidos);
        await update('msi', compra.id, { total: compra.total });
      }
      closeModal();
      toast('Plan actualizado');
      onSaved();
    } catch (e) { toast('Error: ' + e.message, 'danger'); }
  });
}
