import React,{useState} from 'react';
import {Icon} from '../Icons.jsx';
import {HOME_MODES, HOME_SECTIONS, homeLayout} from '../feed/homeLayout.js';
import './homePreferences.css';

function load(key) {
  try { return homeLayout(JSON.parse(localStorage.getItem(key))); }
  catch { return homeLayout(); }
}

export function useHomeLayout(account) {
  const key = 'velocity.home-layout.' + account;
  const [saved,setSaved] = useState(()=>({key,layout:load(key)}));
  const layout = saved.key === key ? saved.layout : load(key);
  function save(value) {
    const next = homeLayout(value);
    let temporary = !account;
    if (account) {
      try { localStorage.setItem(key,JSON.stringify(next)); }
      catch { temporary = true; }
    }
    setSaved({key,layout:next,temporary});
  }
  return {layout,save,temporary:saved.key===key && saved.temporary};
}

function SectionEditor({draft,change,save,close,onEditPrefs}) {
  const {order,hidden} = draft;
  const move = (i,step) => {
    const next = [...order];
    next.splice(i+step,0,...next.splice(i,1));
    change({...draft,order:next});
  };
  const toggle = key => change({...draft,hidden:hidden.includes(key)
    ? hidden.filter(k=>k!==key) : [...hidden,key]});
  return <section className="home-editor" aria-label="Personalizar Inicio" id="home-editor">
    <header><h2>Personalizar Inicio</h2><button type="button" aria-label="Cancelar cambios" onClick={close}><Icon.X sz={18}/></button></header>
    <p>Elige qué secciones aparecen y en qué orden.</p>
    <ol>{order.map((key,i)=>{
      const name=HOME_SECTIONS[key], visible=!hidden.includes(key);
      return <li key={key}>
        <label><input type="checkbox" checked={visible} disabled={visible && hidden.length===order.length-1} onChange={()=>toggle(key)}/>{name}</label>
        <button type="button" disabled={!i} aria-label={'Subir '+name} onClick={()=>move(i,-1)}><Icon.ChevL sz={17}/></button>
        <button type="button" disabled={i===order.length-1} aria-label={'Bajar '+name} onClick={()=>move(i,1)}><Icon.ChevD sz={17}/></button>
      </li>;
    })}</ol>
    <div className="home-editor-actions">
      <button type="button" onClick={()=>change(homeLayout())}>Restablecer</button>
      <button type="button" className="home-save" onClick={()=>{save(draft);close();}}>Guardar</button>
    </div>
    <button type="button" className="home-taste" onClick={()=>{save(draft);close();onEditPrefs();}}>
      <Icon.Edit sz={15}/> Guardar y editar gustos
    </button>
  </section>;
}

export function HomePreferences({layout,save,temporary,onEditPrefs}) {
  const [draft,change]=useState(null);
  const open=!!draft;
  const current=draft || layout;
  return <div className="home-prefs">
    <div className="home-controls">
      <div role="group" aria-label="Prioridad de canciones y playlists">
        {Object.entries(HOME_MODES).map(([id,label])=><button key={id} type="button"
          aria-pressed={current.mode===id} onClick={()=>(open?change:save)({...current,mode:id})}>{label}</button>)}
      </div>
      <button type="button" className="home-config" aria-label="Personalizar Inicio" aria-expanded={open}
        aria-controls={open?'home-editor':undefined} onClick={()=>change(open?null:layout)}>
        <svg viewBox="0 0 24 24" width="19" height="19" aria-hidden="true" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" fill="none">
          <path d="M3 7h4m5 0h9M3 17h9m5 0h4"/><circle cx="9.5" cy="7" r="2.5"/><circle cx="14.5" cy="17" r="2.5"/>
        </svg><span>Personalizar</span>
      </button>
    </div>
    {open&&<SectionEditor draft={draft} change={change} save={save} onEditPrefs={onEditPrefs} close={()=>change(null)}/>}
    {temporary&&<p role="status">Tus cambios se conservarán durante esta sesión.</p>}
  </div>;
}
