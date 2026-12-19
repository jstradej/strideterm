export type Point = { x: number; y: number };

export type AnnotationTool = "rectangle" | "ellipse" | "line" | "arrow" | "pen" | "highlight" | "text";

type Style = { color: string; width: number };

export type Annotation = Style &
  (
    | { tool: "rectangle" | "ellipse" | "line" | "arrow"; start: Point; end: Point }
    | { tool: "pen" | "highlight"; points: Point[] }
    | { tool: "text"; start: Point; text: string }
  );

export function paintAnnotation(context: CanvasRenderingContext2D, annotation: Annotation) {
  context.save();
  context.strokeStyle = annotation.color;
  context.fillStyle = annotation.color;
  context.lineWidth = annotation.width;
  context.lineCap = "round";
  context.lineJoin = "round";
  context.beginPath();

  switch (annotation.tool) {
    case "rectangle": {
      const { start, end } = annotation;
      context.strokeRect(start.x, start.y, end.x - start.x, end.y - start.y);
      break;
    }
    case "ellipse": {
      const { start, end } = annotation;
      context.ellipse(
        (start.x + end.x) / 2,
        (start.y + end.y) / 2,
        Math.abs(end.x - start.x) / 2,
        Math.abs(end.y - start.y) / 2,
        0,
        0,
        Math.PI * 2,
      );
      context.stroke();
      break;
    }
    case "line":
    case "arrow": {
      context.moveTo(annotation.start.x, annotation.start.y);
      context.lineTo(annotation.end.x, annotation.end.y);
      if (annotation.tool === "arrow") {
        const { start, end, width } = annotation;
        const direction = Math.atan2(end.y - start.y, end.x - start.x);
        const length = Math.min(width * 4, Math.hypot(end.x - start.x, end.y - start.y) / 2);
        const left = direction - Math.PI / 6;
        const right = direction + Math.PI / 6;
        context.lineTo(end.x - length * Math.cos(left), end.y - length * Math.sin(left));
        context.moveTo(end.x, end.y);
        context.lineTo(end.x - length * Math.cos(right), end.y - length * Math.sin(right));
      }
      context.stroke();
      break;
    }
    case "pen":
    case "highlight": {
      const [start, ...points] = annotation.points;
      const isHighlight = annotation.tool === "highlight";
      if (isHighlight) {
        context.globalAlpha = 0.32;
        context.lineWidth *= 5;
      }
      if (points.every((point) => point.x === start.x && point.y === start.y)) {
        context.arc(start.x, start.y, context.lineWidth / 2, 0, Math.PI * 2);
        context.fill();
      } else {
        context.moveTo(start.x, start.y);
        for (const point of points) context.lineTo(point.x, point.y);
        context.stroke();
      }
      break;
    }
    case "text":
      context.font = `600 ${annotation.width}px system-ui, sans-serif`;
      context.textBaseline = "top";
      context.fillText(annotation.text, annotation.start.x, annotation.start.y);
      break;
  }

  context.restore();
}
