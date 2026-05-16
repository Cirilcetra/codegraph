import { Button } from "./Button.js";

export interface CardProps {
  title: string;
}

export const Card = (props: CardProps) => {
  return (
    <div className="card">
      <h2>{props.title}</h2>
      <Button label="ok" />
    </div>
  );
};
