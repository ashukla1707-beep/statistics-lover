export interface ScoreTrendPoint {
  label: string
  percentage: number
}

export function ScoreTrendChart({points,description}:{points:ScoreTrendPoint[];description:string}) {
  if (!points.length) return null
  const plotted=points.map((point,index)=>{
    const x=points.length===1?350:38+(index/(points.length-1))*624
    const value=Math.max(0,Math.min(100,point.percentage))
    return {x,y:192-value*1.58,point,index}
  })
  const scoreList=points.map(point=>Math.round(point.percentage*10)/10)
  return <div className="score-trend-chart">
    <p className="score-trend-caption">{description}</p>
    <svg viewBox="0 0 700 240" role="img" aria-label={"Scores in chronological order: "+scoreList.map(value=>value+" percent").join(", ")}>
      {[0,25,50,75,100].map(value=><g key={value}>
        <line x1="38" x2="662" y1={192-value*1.58} y2={192-value*1.58} className="score-trend-gridline"/>
        <text x="30" y={196-value*1.58} textAnchor="end" className="score-trend-axis-label">{value}</text>
      </g>)}
      {plotted.length>1&&<polyline points={plotted.map(point=>point.x+","+point.y).join(" ")} className="score-trend-line"/>}
      {plotted.map(point=><g key={point.index}>
        <circle cx={point.x} cy={point.y} r="6" className="score-trend-dot"/>
        <text x={point.x} y="221" textAnchor="middle" className="score-trend-point-label">{point.index+1}</text>
      </g>)}
    </svg>
    <div className="score-trend-endpoints"><span>Older</span><span>Most recent</span></div>
  </div>
}
