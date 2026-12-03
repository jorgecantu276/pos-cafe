'use client';

import { BookOpen, GitCompareArrows, LockKeyhole, Plus, Search } from 'lucide-react';
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { errorMessage } from '@/lib/pos-types';
import { normalizeMenuText } from '@/lib/menu-cards';
import { supabase } from '@/lib/supabase';
import { useResource } from '@/lib/use-resource';
import { withDeadline } from '@/lib/request-deadline';
import { readRecipeTrial, writeRecipeTrial, type TrialValues } from '@/lib/recipe-trial';

type Recipe = { id: string; name: string; trial_count: number };
type Trial = { id: string; number: number; ingredients: string; method: string; changes: string; created_at: string };
type TrialForm = { name: string; ingredients: string; method: string; changes: string };
const blank: TrialForm = { name: '', ingredients: '', method: '', changes: '' };
const date = new Intl.DateTimeFormat('es-MX', { dateStyle: 'medium', timeZone: 'America/Matamoros' });

export default function RecipeBook({ initialRecipe, startNew = false }: { initialRecipe?: string; startNew?: boolean }) {
  const [actor, setActor] = useState('');
  const [failure, setFailure] = useState('');
  useEffect(() => {
    let active = true;
    let authChanged = false;
    const { data: { subscription } } = supabase.auth.onAuthStateChange((_event, session) => {
      authChanged = true;
      if (active) {
        setActor(session?.user.id ?? '');
        setFailure(session?.user ? '' : 'Inicia sesión para abrir el recetario.');
      }
    });
    void withDeadline(() => supabase.auth.getUser()).then(({ data, error }) => {
      if (active && !authChanged) { if (error || !data.user) setFailure('Inicia sesión para abrir el recetario.'); else setActor(data.user.id); }
    }).catch(() => { if (active) setFailure('No se pudo comprobar la sesión. Actualiza la página.'); });
    return () => { active = false; subscription.unsubscribe(); };
  }, []);
  return actor ? <ActorRecipeBook key={actor} actor={actor} initialRecipe={initialRecipe} startNew={startNew} /> : <p role="status">{failure || 'Comprobando sesión…'}</p>;
}

function ActorRecipeBook({ actor, initialRecipe, startNew = false }: { actor: string; initialRecipe?: string; startNew?: boolean }) {
  const [pending, setPending] = useState(false);
  const [recoveryFailure, setRecoveryFailure] = useState('');
  const [recovering, setRecovering] = useState(false);
  const recoveryLock = useRef(false);
  const refreshPending = useCallback(() => {
    try { setPending(Boolean(readRecipeTrial(localStorage, actor))); }
    catch (error) { setPending(true); setRecoveryFailure(errorMessage(error)); }
  }, [actor]);
  useEffect(() => {
    let active = true;
    queueMicrotask(() => { if (active) refreshPending(); });
    window.addEventListener('storage', refreshPending);
    return () => { active = false; window.removeEventListener('storage', refreshPending); };
  }, [refreshPending]);
  async function save(recipeId: string | undefined, values: TrialValues) {
    try { return await writeRecipeTrial(supabase, localStorage, actor, { recipeId, values }); }
    finally { refreshPending(); }
  }
  const load = useCallback(async (signal: AbortSignal): Promise<Recipe[]> => {
    const { data, error } = await supabase.rpc('pos_smoothies_recipes').abortSignal(signal);
    if (error) throw new Error(error.message);
    return data;
  }, []);
  const [selected, setSelected] = useState<string | null>(null);
  const [creating, setCreating] = useState(startNew);
  const initialSelection = useRef(false);
  const chooseInitial = useCallback((rows: Recipe[]) => {
    if (initialSelection.current) return;
    initialSelection.current = true;
    const linked = rows.find(row => row.id === initialRecipe);
    if (!startNew) setSelected(linked?.id ?? (rows.length === 1 ? rows[0].id : null));
  }, [initialRecipe, startNew]);
  const { data: recipes, loading, error, reload, setData } = useResource(load, [], chooseInitial);
  const [search, setSearch] = useState('');
  const visibleRecipes = recipes.filter(row => normalizeMenuText(row.name).includes(normalizeMenuText(search)));
  const navigation = useRef({ busy: false, dirty: false });
  const recipe = recipes.find(row => row.id === selected);
  const trackEdit = useCallback((busy: boolean, dirty: boolean) => { navigation.current = { busy, dirty }; }, []);

  function open(id: string | null) {
    if (id ? id === selected : creating) return;
    if (navigation.current.busy || (navigation.current.dirty && !confirm('¿Salir de esta prueba sin guardar los cambios?'))) return;
    setSelected(id);
    setCreating(id === null);
  }

  function updateRecipe(row: Recipe) {
    setData(previous => [row, ...previous.filter(item => item.id !== row.id)]);
    setSelected(row.id);
    setCreating(false);
  }

  async function recover() {
    if (recoveryLock.current) return;
    recoveryLock.current = true; setRecovering(true); setRecoveryFailure('');
    try {
      await writeRecipeTrial(supabase, localStorage, actor);
      navigation.current = { busy: false, dirty: false };
      setSelected(null); setCreating(false); await reload();
    } catch (error) { setRecoveryFailure(errorMessage(error)); }
    finally { refreshPending(); recoveryLock.current = false; setRecovering(false); }
  }

  return <div className="recipe-book">
    <header className="recipe-book-heading">
      <div><h1>Mi recetario</h1><p><LockKeyhole size={15} aria-hidden="true" /> Tus pruebas y notas son privadas.</p></div>
      <button type="button" className="admin-primary-button" disabled={pending || recovering || loading || !!error || creating} onClick={() => open(null)}>
        <Plus size={18} aria-hidden="true" /> Nueva receta
      </button>
    </header>
    {pending && <div className="recipe-book-message" role="status"><p>Hay una prueba sin confirmar. Revisa ese guardado antes de crear otra.</p><button type="button" disabled={recovering} onClick={() => void recover()}>{recovering ? 'Revisando…' : 'Revisar prueba pendiente'}</button></div>}
    {recoveryFailure && <p role="alert">{recoveryFailure}</p>}
    {loading ? <p role="status">Cargando recetario…</p> : error ? <div role="alert" className="recipe-book-message">
      <p>No se pudo abrir el recetario.</p><button type="button" className="admin-secondary-button" onClick={() => void reload()}>Reintentar</button>
    </div> : <div className="recipe-book-grid">
      <aside className="recipe-book-panel" aria-label="Mis recetas"><h2>Mis recetas</h2>
        {!!recipes.length && <label className="recipe-search"><Search size={17} aria-hidden="true" /><input type="search" aria-label="Buscar receta" placeholder="Buscar receta" value={search} onChange={event => setSearch(event.target.value)} /></label>}
        {visibleRecipes.length ? <ul>{visibleRecipes.map(row => <li key={row.id}>
          <button type="button" aria-pressed={row.id === selected} onClick={() => open(row.id)}>
            <strong>{row.name}</strong><span>{row.trial_count} {row.trial_count === 1 ? 'prueba' : 'pruebas'}</span>
          </button>
        </li>)}</ul> : <p>{recipes.length ? 'No hay recetas con ese nombre.' : 'Todavía no hay recetas.'}</p>}
      </aside>
      {creating || recipe ? <fieldset disabled={pending || recovering} style={{ border: 0, padding: 0, margin: 0, minWidth: 0 }}><RecipeDetail key={recipe?.id ?? 'new'} recipe={recipe} onChange={updateRecipe} onEditState={trackEdit} save={save} /></fieldset> :
        <section className="recipe-book-panel recipe-book-empty"><BookOpen size={24} aria-hidden="true" />
          <h2>{recipes.length ? 'Elige una receta' : 'Empieza con una bebida'}</h2>
          <p>Anota los ingredientes, guarda tus pruebas y compara los ajustes.</p>
          {!recipes.length && <button type="button" className="admin-primary-button" disabled={pending || recovering} onClick={() => open(null)}>Crear mi primera receta</button>}
        </section>}
    </div>}
  </div>;
}

function RecipeDetail({ recipe, onChange, onEditState, save }: {
  recipe?: Recipe; onChange: (row: Recipe) => void; onEditState: (busy: boolean, dirty: boolean) => void;
  save: (recipeId: string | undefined, values: TrialValues) => ReturnType<typeof writeRecipeTrial>;
}) {
  const currentRecipeId = recipe?.id;
  const load = useCallback(async (signal: AbortSignal): Promise<Trial[]> => {
    if (!currentRecipeId) return [];
    const { data, error } = await supabase.rpc('pos_smoothies_recipe_trials', { p_recipe: currentRecipeId }).abortSignal(signal);
    if (error) throw new Error(error.message);
    return data;
  }, [currentRecipeId]);
  const { data: trials, loading, error, reload, setData } = useResource(load, []);
  const [form, setForm] = useState<TrialForm | null>(recipe ? null : blank);
  const [message, setMessage] = useState('');
  const [failure, setFailure] = useState('');
  const [busy, setBusy] = useState(false);
  const [comparison, setComparison] = useState<{ left: string; right: string } | null>(null);
  const lock = useRef(false);
  const latest = trials[0];
  const dirty = Boolean((form && (form.name !== (recipe?.name ?? '') || form.ingredients !== (latest?.ingredients ?? '')
    || form.method !== (latest?.method ?? '') || form.changes)));
  useEffect(() => { onEditState(busy, dirty); }, [busy, dirty, onEditState]);
  useEffect(() => {
    if (!dirty && !busy) return;
    const beforeUnload = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ''; };
    const onLink = (event: MouseEvent) => {
      if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      const target = event.target instanceof Element ? event.target.closest<HTMLAnchorElement>('a[href]') : null;
      if (!target || target.target === '_blank' || target.hasAttribute('download') || target.origin !== location.origin || target.href === location.href) return;
      if (busy || !confirm('¿Salir del recetario sin guardar los cambios?')) { event.preventDefault(); event.stopPropagation(); }
    };
    document.addEventListener('click', onLink, true);
    window.addEventListener('beforeunload', beforeUnload);
    return () => {
      document.removeEventListener('click', onLink, true);
      window.removeEventListener('beforeunload', beforeUnload);
    };
  }, [busy, dirty]);

  function startTrial() {
    setMessage('');
    setFailure('');
    setForm({ name: recipe?.name ?? '', ingredients: latest?.ingredients ?? '', method: latest?.method ?? '', changes: '' });
  }

  async function saveTrial(event: FormEvent) {
    event.preventDefault();
    if (!form || lock.current) return;
    const values = { ...form, name: (recipe?.name ?? form.name).trim(), ingredients: form.ingredients.trim() };
    if (!values.name || !values.ingredients) { setFailure('Escribe el nombre y los ingredientes con sus cantidades.'); return; }
    lock.current = true;
    setBusy(true);
    setMessage('');
    setFailure('');
    try {
      const { trial, pending: { recipeId } } = await save(recipe?.id, values);
      setData(previous => [trial, ...previous.filter(row => row.id !== trial.id)].sort((a, b) => b.number - a.number));
      onChange({ ...recipe, id: recipeId, name: values.name, trial_count: Math.max(trial.number, recipe?.trial_count ?? 0) });
      setForm(null);
      setMessage('Prueba guardada.');
    } catch (error) { setFailure(`No se confirmó el guardado. ${errorMessage(error)}`); }
    finally { lock.current = false; setBusy(false); }
  }

  return <section className="recipe-book-panel recipe-book-detail">
    <header><h2>{recipe?.name ?? 'Nueva receta'}</h2></header>
    {form && <form onSubmit={saveTrial}>
      {!recipe && <label className="admin-field">Nombre de la receta<input required maxLength={100} value={form.name} disabled={busy} placeholder="Mango con coco" onChange={event => setForm({ ...form, name: event.target.value })} /></label>}
      <label className="admin-field">Ingredientes y cantidades<small>Incluye cuánto rinde y las unidades: g, ml o piezas.</small><textarea required rows={4} maxLength={4000} value={form.ingredients} disabled={busy} placeholder={'Para 1 vaso de 16 oz:\n150 g de mango\n120 ml de leche de coco'} onChange={event => setForm({ ...form, ingredients: event.target.value })} /></label>
      <label className="admin-field">Pasos de preparación (opcional)<textarea rows={3} maxLength={4000} value={form.method} disabled={busy} placeholder={'1. Pesa los ingredientes.\n2. Licúa hasta que quede cremoso.'} onChange={event => setForm({ ...form, method: event.target.value })} /></label>
      <label className="admin-field">Resultado y próximo ajuste (opcional)<textarea rows={3} maxLength={4000} value={form.changes} disabled={busy} placeholder="Quedó muy espeso. La próxima vez probaré con menos hielo." onChange={event => setForm({ ...form, changes: event.target.value })} /></label>
      <div className="recipe-book-actions"><button type="submit" className="admin-primary-button" disabled={busy}>{busy ? 'Guardando…' : 'Guardar prueba'}</button>
        {recipe && <button type="button" className="admin-secondary-button" disabled={busy} onClick={() => { if (dirty && !confirm('¿Descartar los cambios de esta prueba?')) return; setForm(null); setFailure(''); }}>Cancelar</button>}
      </div>
    </form>}
    {failure && <p className="recipe-book-message" role="alert">{failure}</p>}
    {message && <p className="recipe-book-message" role="status">{message}</p>}
    {recipe && <div className="recipe-history">
      <div className="recipe-book-actions">
        {!form && <button type="button" className="admin-secondary-button" disabled={loading || !!error} onClick={startTrial}>Hacer otra prueba</button>}
        {trials.length > 1 && !loading && !error && <button type="button" className="admin-secondary-button" aria-expanded={comparison !== null} onClick={() =>
          setComparison(comparison ? null : { left: trials[1].id, right: trials[0].id })}><GitCompareArrows size={17} aria-hidden="true" />{comparison ? 'Ver historial' : 'Comparar pruebas'}</button>}
      </div>
      {loading ? <p role="status">Cargando pruebas…</p> : error ? <div role="alert" className="recipe-book-message"><p>No se pudieron abrir las pruebas.</p><button type="button" onClick={() => void reload()}>Reintentar</button></div> :
        comparison ? <div className="recipe-comparison" aria-label="Comparación de pruebas">{(['left', 'right'] as const).map((side, index) => {
          const selectedTrial = trials.find(trial => trial.id === comparison[side]) ?? trials[index];
          const otherTrial = trials.find(trial => trial.id === comparison[side === 'left' ? 'right' : 'left']);
          return <section key={side}>
            <label className="admin-field">{index === 0 ? 'Primera versión' : 'Segunda versión'}
              <select value={selectedTrial.id} onChange={event => setComparison({ ...comparison, [side]: event.target.value })}>
                {trials.map(trial => <option key={trial.id} value={trial.id}>Prueba {trial.number} · {date.format(new Date(trial.created_at))}</option>)}
              </select>
            </label>
            <TrialDetails trial={selectedTrial} compareWith={otherTrial} />
          </section>;
        })}</div> : trials.map((trial, index) => <details key={trial.id} open={index === 0 || undefined}>
          <summary><strong>Prueba {trial.number}</strong><span>{date.format(new Date(trial.created_at))}</span></summary>
          <TrialDetails trial={trial} />
        </details>)}
    </div>}
  </section>;
}

function TrialDetails({ trial, compareWith }: { trial: Trial; compareWith?: Trial }) {
  const fields = [['ingredients', 'Ingredientes y cantidades'], ['method', 'Preparación'], ['changes', 'Qué cambiaría']] as const;
  return <dl>{fields.filter(([key]) => trial[key] || compareWith?.[key]).map(([key, label]) =>
    <div key={key} className={compareWith && trial[key] !== compareWith[key] ? 'recipe-difference' : undefined}>
      <dt>{label}</dt><dd>{trial[key] || '—'}</dd>
    </div>)}</dl>;
}
