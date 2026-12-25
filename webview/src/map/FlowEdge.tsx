// An arrow with dots travelling along it, showing which way a request flows. The dots are drawn on top
// of the normal line, so dashed styles (inferred, runs later, loops back) keep their meaning.
import { BaseEdge, getBezierPath, getSmoothStepPath, type Edge, type EdgeProps } from '@xyflow/react';

export type FlowEdgeType = Edge<{ curve?: string }, 'flow'>;

const SECONDS = 1.8;
const DOTS = 2;

export function FlowEdge(props: EdgeProps<FlowEdgeType>) {
  const [path, labelX, labelY] = props.data?.curve === 'smoothstep' ? getSmoothStepPath(props) : getBezierPath(props);
  return (
    <>
      <BaseEdge
        id={props.id}
        path={path}
        labelX={labelX}
        labelY={labelY}
        label={props.label}
        labelStyle={props.labelStyle}
        labelShowBg={props.labelShowBg}
        labelBgStyle={props.labelBgStyle}
        labelBgPadding={props.labelBgPadding}
        labelBgBorderRadius={props.labelBgBorderRadius}
        markerStart={props.markerStart}
        markerEnd={props.markerEnd}
        style={props.style}
        interactionWidth={props.interactionWidth}
      />
      {Array.from({ length: DOTS }, (_, i) => (
        <circle key={i} className="fm-flow-dot" r={3}>
          {/* A negative start puts the dots on their way at once, evenly spaced. */}
          <animateMotion path={path} dur={`${SECONDS}s`} begin={`${(-i * SECONDS) / DOTS}s`} repeatCount="indefinite" />
        </circle>
      ))}
    </>
  );
}
