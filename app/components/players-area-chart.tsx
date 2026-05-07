"use client";

import {
  Area,
  AreaChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis
} from "recharts";

type ChartPoint = {
  time: string;
  players: number;
};

export default function PlayersAreaChart({
  data,
  height,
  gradientId,
  strokeColor,
  topOpacity,
  bottomOpacity,
  hourLabel = false,
  showTooltip = true
}: {
  data: ChartPoint[];
  height: number;
  gradientId: string;
  strokeColor: string;
  topOpacity: number;
  bottomOpacity: number;
  hourLabel?: boolean;
  showTooltip?: boolean;
}) {
  return (
    <ResponsiveContainer width="100%" height={height}>
      <AreaChart data={data}>
        <defs>
          <linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor={strokeColor} stopOpacity={topOpacity} />
            <stop offset="100%" stopColor={strokeColor} stopOpacity={bottomOpacity} />
          </linearGradient>
        </defs>
        <CartesianGrid stroke="#28445f" strokeDasharray="4 4" />
        <XAxis
          dataKey="time"
          stroke="#95a7c2"
          tickFormatter={hourLabel ? (v) => String(v).replace(":00", "時") : undefined}
        />
        <YAxis stroke="#95a7c2" />
        {showTooltip ? (
          <Tooltip
            contentStyle={{
              background: "rgba(10, 15, 28, 0.95)",
              border: "1px solid rgba(94, 210, 255, 0.35)",
              borderRadius: "10px"
            }}
          />
        ) : null}
        <Area
          type="monotone"
          dataKey="players"
          stroke={strokeColor}
          strokeWidth={3}
          fill={`url(#${gradientId})`}
        />
      </AreaChart>
    </ResponsiveContainer>
  );
}
