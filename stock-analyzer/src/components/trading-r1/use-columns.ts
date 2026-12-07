/**
 * 화면 폭을 터미널 칸(columns)으로 재는 훅.
 *
 * 원본 TUI 는 모든 판단을 `columns` 로 한다(로고를 그릴지, 푸터가 무엇을 버릴지).
 * 웹에서도 같은 기준을 쓰려면 모노스페이스 한 칸의 실제 픽셀 폭을 재야 한다.
 */
import { useEffect, useState, type RefObject } from 'react';

function measureCharWidth(element: HTMLElement): number {
  try {
    const style = getComputedStyle(element);
    const canvas = document.createElement('canvas');
    const context = canvas.getContext('2d');
    if (!context) return 7.5;
    context.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
    const width = context.measureText('MMMMMMMMMM').width / 10;
    return width > 0 ? width : 7.5;
  } catch {
    return 7.5;
  }
}

export function useColumns(ref: RefObject<HTMLElement | null>): number {
  const [columns, setColumns] = useState(80);
  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    const measure = () => {
      setColumns(Math.max(20, Math.floor(element.clientWidth / measureCharWidth(element))));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [ref]);
  return columns;
}
