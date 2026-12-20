/** The nine tiles in the wordmark, unfolded into a stepped study path. */
export function CourseMark() {
  return <svg className="course-mark" aria-hidden="true" viewBox="0 0 250 186" fill="none">
    <path d="M11 125 120 69 239 125 126 183Z" fill="#ced9fa" opacity=".55"/>
    {[
      [125, 24, 43, 0],
      [87, 52, 34, 0], [163, 31, 55, 1],
      [49, 83, 22, 0], [125, 67, 38, 2], [201, 42, 63, 3],
      [87, 102, 22, 1], [163, 86, 38, 2],
      [125, 128, 15, 0],
    ].map(([x, y, height, color], index) => {
      const [top, left, right] = [
        ['#ffffff', '#c1d3ff', '#96b1f4'],
        ['#c2bafa', '#9b93e5', '#7569c9'],
        ['#698cfa', '#456de5', '#3052bd'],
        ['#ffd589', '#ffbc58', '#ed9142'],
      ][color];
      return <g key={index} transform={'translate(' + x + ' ' + y + ')'}>
        <path d={'M-34 0 0 17v' + height + 'l-34-17Z'} fill={left}/>
        <path d={'M34 0 0 17v' + height + 'l34-17Z'} fill={right}/>
        <path d="M0-17 34 0 0 17-34 0Z" fill={top}/>
      </g>;
    })}
    <path d="m116 67 7 4 12-7" stroke="white" strokeWidth="3.6" strokeLinecap="round" strokeLinejoin="round"/>
    <path d="M201 38V5m0 0 19 5-19 8" fill="#3b61da" stroke="#2449ba" strokeWidth="3" strokeLinejoin="round" strokeLinecap="round"/>
  </svg>;
}
