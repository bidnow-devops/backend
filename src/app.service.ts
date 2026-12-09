import { Injectable, NotFoundException, OnModuleInit } from "@nestjs/common";
import { CoffeeOrder, createOrderStore, OrderStore } from "./order-store";

export const menu = [
  {
    id: "espresso",
    name: "Espresso",
    description: "Rich and bold, served straight.",
    price: 2.5,
  },
  {
    id: "latte",
    name: "Vanilla Latte",
    description: "Espresso, steamed milk, and vanilla.",
    price: 4.5,
  },
  {
    id: "cold-brew",
    name: "Cold Brew",
    description: "Slow-steeped and refreshingly smooth.",
    price: 4,
  },
  {
    id: "cappuccino",
    name: "Cappuccino",
    description: "A classic with a cloud of milk foam.",
    price: 4,
  },
] as const;

@Injectable()
export class AppService implements OnModuleInit {
  // Where orders are kept is decided by the environment: see createOrderStore.
  private readonly store: OrderStore = createOrderStore();

  async onModuleInit() {
    await this.store.init();
  }

  isReady() {
    return this.store.ready();
  }

  getMenu() {
    return menu;
  }

  createOrder(itemId: string): Promise<CoffeeOrder> {
    const item = menu.find((drink) => drink.id === itemId);
    if (!item) {
      throw new NotFoundException("That drink is not on the menu.");
    }

    return this.store.add({
      item,
      message: `Your ${item.name} is on its way!`,
    });
  }
}
