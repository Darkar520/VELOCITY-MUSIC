import {useEffect,useRef,useState} from 'react';
import {api} from '../../api.js';
import {CoverImg} from '../../components.jsx';
import {Icon} from '../../Icons.jsx';
import {filterMusicSuggestions} from '../../../../shared/musicSearchFilter.js';
import {artistInitials,cleanEntitySubtitle} from './organizeResults.js';

function Completion({title,term}) {
  const length = title.toLowerCase().startsWith(term.toLowerCase()) ? term.length : 0;
  return <>{title.slice(0,length)}<strong>{title.slice(length)}</strong></>;
}

export function SearchField({draft,setDraft,submit,history,removeSearch,choose,offline}) {
  const [items,setItems] = useState([]);
  const [open,setOpen] = useState(false);
  const [active,setActive] = useState(-1);
  const input = useRef(null);
  const term = draft.trim();
  const rows = term ? items : history.map(title=>({title,type:'history'}));
  const show = open && (!offline || !term) && rows.length > 0;
  useEffect(()=>{
    setItems([]);
    setActive(-1);
    if (!open || !term || offline) return;
    const controller = new AbortController();
    const timer = setTimeout(()=>{
      api.searchSuggestions(term,controller.signal).then(suggestions=>{
        if (!controller.signal.aborted) setItems(filterMusicSuggestions(suggestions || []));
      }).catch(()=>{});
    },150);
    return ()=>{ clearTimeout(timer); controller.abort(); };
  },[term,open,offline]);
  const complete = value => { setDraft(value); setOpen(true); input.current.focus(); };
  const pick = row => {
    setOpen(false);
    input.current.blur();
    if (!row || row.type==='query' || row.type==='history') submit(row?.title || term);
    else choose(row);
  };
  const keydown = e => {
    if (e.nativeEvent.isComposing) return;
    if (e.key === 'Escape') { setOpen(false); setActive(-1); input.current.blur(); }
    if (e.key === 'Enter') { e.preventDefault(); pick(show && active >= 0 ? rows[active] : null); }
    if (!['ArrowDown','ArrowUp'].includes(e.key)) return;
    e.preventDefault();
    setOpen(true);
    if (rows.length) setActive(i => e.key === 'ArrowDown' ? (i+1)%rows.length : (i<=0 ? rows.length-1 : i-1));
  };
  return <div className="vm-find-field" onBlur={e=>{
    if (!e.currentTarget.contains(e.relatedTarget)) setOpen(false);
  }}>
    <div className="vm-input">
      <button type="button" aria-label="Buscar" onClick={()=>pick(null)}><Icon.Search c="var(--txt-1)" sz={20}/></button>
      <input ref={input} role="combobox" aria-label="Buscar música" autoComplete="off" enterKeyHint="search"
        aria-controls="vm-suggestions" aria-expanded={!!show} aria-autocomplete="list"
        aria-activedescendant={show && active>=0 ? 'vm-choice-'+active : undefined}
        placeholder={offline ? 'Buscar en mi biblioteca…' : 'Artistas, canciones, álbumes…'}
        value={draft} onKeyDown={keydown} onFocus={()=>setOpen(true)}
        onChange={e=>{ setDraft(e.target.value); setOpen(true); }} />
      {draft && <button type="button" aria-label="Limpiar" onClick={()=>complete('')}><Icon.X c="var(--txt-1)" sz={17}/></button>}
    </div>
    {show && <div className="vm-choices" role="listbox" id="vm-suggestions" aria-label={term?'Sugerencias':'Búsquedas recientes'}
      onMouseDown={e=>e.preventDefault()}>
      {rows.map((row,i)=>{
        const isArtist = row.type === 'artist';
        const initials = isArtist ? artistInitials(row.title) : '';
        const subtitle = row.subtitle ? cleanEntitySubtitle(row, {stripKind:false}) : '';
        return <div key={i} className="vm-choice" role="option" aria-selected={active===i} id={'vm-choice-'+i}>
        <button className="vm-choice-main" onClick={()=>pick(row)}>
          {row.cover || isArtist ? <span className={isArtist ? 'vm-choice-art vm-choice-artist' : 'vm-choice-art'}>
              <CoverImg src={row.cover || ''} radius={isArtist?999:8} size={128} alt=""
                fallback={isArtist ? <span className="vm-artist-fallback vm-artist-fallback-sm" aria-hidden="true">{initials || <Icon.User c="var(--txt-1)" sz={16}/>}</span> : null}
                style={{width:38,height:38}}/>
            </span>
            : row.type==='history' ? <Icon.Clock c="var(--txt-2)" sz={17}/> : <Icon.Search c="var(--txt-2)" sz={17}/>}
          <span>{row.type==='query'?<Completion title={row.title} term={term}/>:row.title}
            {subtitle && <small>{subtitle}</small>}</span>
        </button>
        {row.type==='history' && <button aria-label={'Quitar '+row.title} onClick={()=>removeSearch(row.title)}><Icon.X c="var(--txt-2)" sz={16}/></button>}
        <button aria-label={'Completar con '+row.title} onClick={()=>complete(row.title)}>↖</button>
      </div>;})}
    </div>}
  </div>;
}
