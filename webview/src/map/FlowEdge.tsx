// An arrow with dots travelling along it, showing which way a request flows. The dots are drawn on top
// of the normal line, so dashed styles (inferred, runs later, loops back) keep their meaning.
import { useEffect, useRef } from 'react';
import { BaseEdge, getBezierPath, getSmoothStepPath, type Edge, type EdgeProps } from '@xyflow/react';

/** The data shown travelling in a walkthrough; `reverse` when it goes against the arrow (a result coming back). */
export interface Packet {
  text: string | null;
  reverse: boolean;
}

export type FlowEdgeType = Edge<{ curve?: string; packet?: Packet }, 'flow'>;

const SECONDS = 1.8;
const DOTS = 2;
const PACKET_SECONDS = 2.4;
const CHARACTER_WIDTH = 6;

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
      {props.data?.packet ? (
        <PacketDot path={path} packet={props.data.packet} />
      ) : (
        Array.from({ length: DOTS }, (_, i) => (
          <circle key={i} className="fm-flow-dot" r={5}>
            {/* A negative start puts the dots on their way at once, evenly spaced. */}
            <animateMotion path={path} dur={`${SECONDS}s`} begin={`${(-i * SECONDS) / DOTS}s`} repeatCount="indefinite" />
          </circle>
        ))
      )}
    </>
  );
}

function PacketDot({ path, packet }: { path: string; packet: Packet }) {
  const width = (packet.text?.length ?? 0) * CHARACTER_WIDTH + 12;
  // SVG time starts with the page, so each trip is started by hand to set off from the right end.
  const motion = useRef<SVGAnimationElement>(null);
  useEffect(() => {
    motion.current?.beginElement();
  }, [path, packet.reverse]);
  return (
    <g className="fm-packet">
      {packet.text ? (
        <>
          <rect x={-width / 2} y={-9} width={width} height={18} rx={9} />
          <text textAnchor="middle" dominantBaseline="central">
            {packet.text}
          </text>
        </>
      ) : (
        <circle r={8} />
      )}
      <animateMotion
        ref={motion}
        begin="indefinite"
        path={path}
        dur={`${PACKET_SECONDS}s`}
        repeatCount="indefinite"
        calcMode="linear"
        keyPoints={packet.reverse ? '1;0' : '0;1'}
        keyTimes="0;1"
      />
    </g>
  );
}
