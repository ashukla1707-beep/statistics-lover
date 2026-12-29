export interface ScoreTrendPoint {
  label: string
  percentage: number
}

const clampPercentage = (value:number) => Math.max(0,Math.min(100,value))
const formatPercentage = (value:number) => {
  const rounded=Math.round(value*10)/10
  return (Number.isInteger(rounded)?String(rounded):rounded.toFixed(1))+'%'
}

function readableAxisMaximum(maximum:number):number {
  if(maximum<=10)return 10
  if(maximum<=20)return 20
  if(maximum<=40)return 50
  if(maximum<=60)return 75
  return 100
}

export function ScoreTrendChart({points,description}:{points:ScoreTrendPoint[];description:string}) {
  if (!points.length) return null

  const values=points.map(point=>clampPercentage(point.percentage))
  const axisMaximum=readableAxisMaximum(Math.max(...values))
  const tickValues=Array.from({length:5},(_,index)=>axisMaximum*index/4)
  const chartBottom=192
  const chartHeight=158
  const yFor=(value:number)=>chartBottom-(value/axisMaximum)*chartHeight
  const plotted=points.map((point,index)=>{
    const x=points.length===1?350:38+(index/(points.length-1))*624
    const value=values[index]
    const y=yFor(value)
    return {x,y,value,index}
  })
  const scoreList=values.map(formatPercentage)

  return <div className="score-trend-chart">
    <p className="score-trend-caption">{description}</p>
    <svg viewBox="0 0 700 240" role="img" aria-label={"Scores in chronological order: "+scoreList.join(", ")}>
      {tickValues.map(value=><g key={value}>
        <line x1="38" x2="662" y1={yFor(value)} y2={yFor(value)} className="score-trend-gridline"/>
        <text x="30" y={yFor(value)+4} textAnchor="end" className="score-trend-axis-label">{formatPercentage(value)}</text>
      </g>)}
      {plotted.length>1&&<polyline points={plotted.map(point=>point.x+","+point.y).join(" ")} className="score-trend-line"/>}
      {plotted.map(point=><g key={point.index}>
        <circle cx={point.x} cy={point.y} r="6" className="score-trend-dot"/>
        <text x={point.x} y={Math.max(20,point.y-12)} textAnchor="middle" className="score-trend-value-label">{formatPercentage(point.value)}</text>
        <text x={point.x} y="221" textAnchor="middle" className="score-trend-point-label">{point.index+1}</text>
      </g>)}
    </svg>
    <div className="score-trend-endpoints"><span>Older</span><span>Most recent</span></div>
  </div>
}
