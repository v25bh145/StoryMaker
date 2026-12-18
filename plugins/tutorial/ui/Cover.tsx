import type { Lesson } from './content'

// Decorative card covers. Instructional images come from the running app.
function Artwork({ id }: { id: string }) {
  switch (id) {
    case 'create': return <>
      <path fill="var(--deep)" d="M56 42Q89 33 120 51Q151 33 184 42V112Q145 105 120 119Q95 105 56 112Z" />
      <path fill="var(--page)" d="M63 34Q92 25 120 43Q148 25 177 34V104Q146 96 120 112Q94 96 63 104Z" />
      <path d="M120 43V112M75 53q17-3 32 5M75 66q17-3 32 5M75 79q17-3 24 2M134 65q17-8 31-7M134 78q17-8 31-7" />
      <path fill="var(--warm)" d="M145 33v24l8-6 8 3V30Z" />
    </>
    case 'writing': return <g transform="rotate(-8 120 76)">
      <rect x="77" y="27" width="86" height="99" rx="5" fill="var(--deep)" />
      <rect x="70" y="21" width="86" height="99" rx="5" fill="var(--page)" />
      <path d="M84 41h32M84 54h56M84 67h39M84 80h26M84 98h39" />
      <path fill="var(--warm)" d="M118 94l7-21 51-38q9-6 14 2t-2 11l-51 38Z" />
      <path d="M125 73l12 13M167 42l11 13M118 94l9-4-6-6Z" fill="var(--deep)" />
    </g>
    case 'graph': return <>
      <path d="M63 79l39-45 26 43-65 2 32 34 33-36 49-27M128 77l47 30M102 34l75 16" />
      {[[63,79,14],[102,34,10],[95,113,8],[177,50,13],[175,107,10],[128,77,20]].map(([x,y,r], i) =>
        <circle key={i} cx={x} cy={y} r={r} fill={i === 5 ? 'var(--deep)' : i % 2 ? 'var(--page)' : 'var(--warm)'} />)}
      <circle cx="128" cy="72" r="5" fill="var(--page)" />
      <path d="M118 88q10-18 20 0" fill="var(--page)" />
    </>
    case 'assistant': return <>
      <path fill="var(--deep)" d="M105 65h74q9 0 9 9v26q0 10-9 10h-6v14l-21-14h-47q-10 0-10-10V74q0-9 10-9Z" />
      <path fill="var(--page)" d="M64 31h78q11 0 11 11v35q0 10-11 10H94l-23 17V87h-7q-10 0-10-10V42q0-11 10-11Z" />
      <path d="M72 49h49M72 61h63M72 73h35" />
      <path fill="var(--warm)" d="M166 23q3 17 17 20-14 2-17 19-3-17-17-19 14-3 17-20Z" />
    </>
    case 'video': return <g transform="rotate(-6 120 75)">
      <rect x="55" y="34" width="130" height="84" rx="7" fill="var(--deep)" />
      <path fill="var(--page)" d="M55 49h130v54H55Z" />
      {Array.from({length: 8}, (_, i) => <path key={i} stroke="var(--page)" strokeWidth="5" d={`M${66+i*15} 42h4m-4 69h4`} />)}
      <path fill="var(--warm)" d="M108 59l29 17-29 17Z" />
    </g>
    case 'arrange': return <>
      {[0,1,2].map(i => <g key={i} transform={`translate(${i*13} ${i*7})`}>
        <rect x="66" y="20" width="75" height="87" rx="5" fill="var(--page)" />
        <path d="M78 39h48M78 52h48M78 65h22" />
      </g>)}
      <circle cx="164" cy="96" r="23" fill="var(--warm)" />
      <path d="M164 82v26m-10-11 10 11 10-11" />
    </>
    case 'models': return <>
      <rect x="62" y="29" width="116" height="90" rx="12" fill="var(--page)" />
      {[0,1,2].map(i => <g key={i} transform={`translate(0 ${i*24})`}>
        <path d="M78 50h84" /><circle cx={[94,143,116][i]} cy="50" r="8" fill="var(--warm)" />
      </g>)}
    </>
    case 'template': return <>
      <rect x="58" y="31" width="96" height="77" rx="5" fill="var(--deep)" />
      <rect x="84" y="43" width="96" height="77" rx="5" fill="var(--page)" />
      <path fill="var(--warm)" d="M95 54h73v15H95zM95 80h25v28H95z" />
      <path d="M131 83h37M131 94h37M131 105h18" />
    </>
    case 'tasks': return <>
      <rect x="78" y="28" width="85" height="95" rx="9" fill="var(--page)" />
      <rect x="100" y="20" width="41" height="16" rx="6" fill="var(--warm)" />
      {[0,1,2].map(i => <path key={i} d={`M91 ${56+i*22}l5 5 10-11m9 6h32`} />)}
    </>
    default: return <>
      {[0,1,2].map(i => <g key={i} transform={`translate(0 ${i*27})`}>
        <rect x={i===1?70:56} y="32" width="114" height="27" rx="12" fill={i === 1 ? 'var(--warm)' : 'var(--page)'} />
        <path d="M91 33v25M102 45h48" />
      </g>)}
    </>
  }
}

export function Cover({ lesson, language }: { lesson: Lesson; language: number }) {
  return <span className={'cover tone-' + lesson.id}>
    <svg viewBox="0 0 240 148" role="img" aria-label={lesson.nav[language]} fill="none"
      stroke="var(--deep)" strokeWidth="2.2" strokeLinejoin="round" strokeLinecap="round">
      <circle cx="118" cy="76" r="64" fill="var(--page)" opacity=".42" stroke="none" />
      <ellipse cx="120" cy="75" rx="104" ry="44" transform="rotate(-19 120 75)" opacity=".26" strokeWidth="1" />
      <circle cx="38" cy="104" r="5" fill="var(--warm)" stroke="none" />
      <path d="M195 32h12m-6-6v12M42 55h8m-4-4v8" opacity=".65" />
      <Artwork id={lesson.id} />
    </svg>
  </span>
}
