// Starter ingredients and dinners for the meal planner (src/meal-plan.ts). Plain, common
// weeknight dinners written for this project, with generic ingredient names and no brands.
// Prices are rough estimates of a regular one-pack shelf price, there to be corrected with
// meal_price; shelfDays is how long it keeps as bought. freeze = buy on the stock-up trip,
// freeze, thaw the night before. The owner's own saved dinners (meal_recipe_add) sit next
// to these and plans lean on them.

export interface MealIngredient {
  id: string;
  name: string;
  aisle: string;
  /** Recipe amounts use this unit. */
  unit: string;
  /** How much one pack holds, in `unit`. */
  pack: number;
  packLabel: string;
  /** Estimated dollars for one pack. */
  price: number;
  shelfDays: number;
  freeze?: boolean;
  /** Basics assumed on hand until the owner says otherwise. */
  staple?: boolean;
  allergens?: string[];
  /** The bulk store's size and price, used when a bulk store is set (settings bulk_store). */
  bulk?: { pack: number; packLabel: string; price: number };
  /** Weekend prep verb, e.g. "dice". No verb = nothing to do ahead. */
  prep?: string;
}

export interface MealRecipe {
  id: string;
  name: string;
  minutes: number;
  protein: string;
  cuisine: string;
  kid: boolean;
  /** [ingredient id, amount for 4 servings] */
  ingredients: Array<[string, number]>;
  steps: string[];
  /** What can be done on prep day for a dinner later in the week. */
  ahead?: string;
  /** The prep-day step leaves raw meat in the fridge: good for 2 days, not 3. */
  aheadRaw?: boolean;
  /** One of the owner's own saved dinners. Plans lean on these. */
  home?: boolean;
}

const i = (
  id: string, name: string, aisle: string, unit: string, pack: number, packLabel: string,
  price: number, shelfDays: number, extra: Partial<MealIngredient> = {},
): MealIngredient => ({ id, name, aisle, unit, pack, packLabel, price, shelfDays, ...extra });

const MEAT = 'Meat & seafood';
const PRODUCE = 'Produce';
const DAIRY = 'Dairy & eggs';
const PANTRY = 'Pantry';
const SPICE = 'Spices & oils';
const FROZEN = 'Frozen';
const BREAD = 'Bread & tortillas';

const FISH = { allergens: ['fish'] };
const MILK = { allergens: ['dairy'] };
const WHEAT = { allergens: ['gluten', 'wheat'] };

export const CATALOG_INGREDIENTS: MealIngredient[] = [
  i('chicken-thigh', 'boneless chicken thighs', MEAT, 'lb', 2, '2 lb pack', 9.5, 120, { freeze: true }),
  i('chicken-breast', 'boneless chicken breasts', MEAT, 'lb', 2, '2 lb pack', 9.5, 120, { freeze: true }),
  i('chicken-drumstick', 'chicken drumsticks', MEAT, 'lb', 3, '3 lb pack', 6.5, 120, { freeze: true }),
  i('whole-chicken', 'whole chicken', MEAT, 'each', 1, '1 bird', 12, 120, { freeze: true }),
  i('ground-turkey', 'ground turkey', MEAT, 'lb', 1, '1 lb pack', 5.5, 120, { freeze: true }),
  i('ground-beef', 'lean ground beef', MEAT, 'lb', 1, '1 lb pack', 6.5, 120, { freeze: true }),
  i('beef-stew', 'beef stew meat', MEAT, 'lb', 1.5, '1.5 lb pack', 11, 120, { freeze: true }),
  i('pork-chop', 'boneless pork chops', MEAT, 'lb', 1.5, '1.5 lb pack', 8, 120, { freeze: true }),
  i('ground-pork', 'ground pork', MEAT, 'lb', 1, '1 lb pack', 5, 120, { freeze: true }),
  i('sausage', 'Italian sausage', MEAT, 'lb', 1, '1 lb pack', 6, 120, { freeze: true }),
  i('salmon', 'salmon fillets', MEAT, 'lb', 1.5, '1.5 lb frozen bag', 14, 120, { freeze: true, ...FISH }),
  i('white-fish', 'white fish fillets', MEAT, 'lb', 2, '2 lb frozen bag', 12, 120, { freeze: true, ...FISH }),
  i('shrimp', 'peeled shrimp', FROZEN, 'lb', 1, '1 lb frozen bag', 10, 120, { freeze: true, allergens: ['shellfish'] }),

  i('egg', 'eggs', DAIRY, 'each', 12, 'dozen', 4, 28, { allergens: ['egg'] }),
  i('milk', 'whole milk', DAIRY, 'cup', 8, 'half gallon', 3.5, 10, MILK),
  i('butter', 'butter', DAIRY, 'tbsp', 32, '1 lb (4 sticks)', 5, 60, MILK),
  i('cheddar', 'shredded cheddar', DAIRY, 'cup', 2, '8 oz bag', 3.5, 30, MILK),
  i('mozzarella', 'shredded mozzarella', DAIRY, 'cup', 2, '8 oz bag', 3.5, 30, MILK),
  i('parmesan', 'grated parmesan', DAIRY, 'cup', 1.5, '6 oz tub', 4.5, 60, MILK),
  i('yogurt', 'plain yogurt', DAIRY, 'cup', 4, '32 oz tub', 4, 21, MILK),
  i('feta', 'crumbled feta', DAIRY, 'cup', 1, '4 oz tub', 3.5, 21, MILK),

  i('onion', 'yellow onions', PRODUCE, 'each', 6, '3 lb bag', 3.5, 30),
  i('garlic', 'garlic', PRODUCE, 'clove', 30, '3-head pack', 2.5, 30),
  i('potato', 'gold potatoes', PRODUCE, 'lb', 3, '3 lb bag', 4, 30),
  i('sweet-potato', 'sweet potatoes', PRODUCE, 'lb', 1, '1 lb', 1.5, 21),
  i('carrot', 'carrots', PRODUCE, 'lb', 2, '2 lb bag', 2.5, 21),
  i('broccoli', 'broccoli', PRODUCE, 'lb', 1, '1 lb crown', 2.5, 7),
  i('bell-pepper', 'bell peppers', PRODUCE, 'each', 3, '3-pack', 4, 10),
  i('spinach', 'baby spinach', PRODUCE, 'oz', 5, '5 oz box', 3.5, 6),
  i('lettuce', 'romaine lettuce', PRODUCE, 'each', 1, '1 head', 2.5, 7),
  i('tomato', 'tomatoes', PRODUCE, 'each', 4, '4 tomatoes', 3, 7),
  i('cucumber', 'cucumbers', PRODUCE, 'each', 1, '1 cucumber', 1, 7),
  i('zucchini', 'zucchini', PRODUCE, 'each', 2, '2 zucchini', 2.5, 7),
  i('green-beans', 'green beans', PRODUCE, 'lb', 1, '1 lb bag', 3, 7),
  i('cabbage', 'shredded cabbage', PRODUCE, 'oz', 14, '14 oz bag', 3, 10),
  i('mushroom', 'white mushrooms', PRODUCE, 'oz', 8, '8 oz box', 3, 7),
  i('avocado', 'avocados', PRODUCE, 'each', 1, '1 avocado', 1.5, 5),
  i('lemon', 'lemons', PRODUCE, 'each', 1, '1 lemon', 0.75, 21),
  i('lime', 'limes', PRODUCE, 'each', 1, '1 lime', 0.5, 21),
  i('scallion', 'scallions', PRODUCE, 'bunch', 1, '1 bunch', 1, 7),
  i('cilantro', 'cilantro', PRODUCE, 'bunch', 1, '1 bunch', 1, 7),
  i('ginger', 'fresh ginger', PRODUCE, 'tbsp', 8, '1 knob', 1, 21),

  i('tortilla', 'flour tortillas', BREAD, 'each', 10, '10-pack', 3.5, 21, WHEAT),
  i('bun', 'burger buns', BREAD, 'each', 8, '8-pack', 3.5, 7, WHEAT),
  i('bread', 'crusty bread', BREAD, 'each', 1, '1 loaf', 3.5, 4, WHEAT),

  i('rice', 'long-grain rice', PANTRY, 'cup', 10, '5 lb bag', 5.5, 365),
  i('spaghetti', 'spaghetti', PANTRY, 'oz', 16, '1 lb box', 1.75, 365, WHEAT),
  i('penne', 'penne', PANTRY, 'oz', 16, '1 lb box', 1.75, 365, WHEAT),
  i('noodle', 'egg noodles', PANTRY, 'oz', 12, '12 oz bag', 2.5, 365, { allergens: ['gluten', 'wheat', 'egg'] }),
  i('crushed-tomato', 'crushed tomatoes', PANTRY, 'can', 1, '28 oz can', 2.5, 365),
  i('marinara', 'marinara sauce', PANTRY, 'jar', 1, '24 oz jar', 3.5, 365),
  i('black-bean', 'black beans', PANTRY, 'can', 1, '15 oz can', 1.25, 365),
  i('chickpea', 'chickpeas', PANTRY, 'can', 1, '15 oz can', 1.25, 365),
  i('lentil', 'red lentils', PANTRY, 'cup', 2.5, '1 lb bag', 2.5, 365),
  i('coconut-milk', 'coconut milk', PANTRY, 'can', 1, '13.5 oz can', 2.5, 365),
  i('chicken-broth', 'chicken broth', PANTRY, 'cup', 4, '32 oz carton', 3, 365),
  i('veg-broth', 'vegetable broth', PANTRY, 'cup', 4, '32 oz carton', 3, 365),
  i('breadcrumb', 'breadcrumbs', PANTRY, 'cup', 3, '15 oz canister', 2.5, 180, WHEAT),
  i('flour', 'all-purpose flour', PANTRY, 'cup', 18, '5 lb bag', 4, 365, WHEAT),
  i('peanut-butter', 'peanut butter', PANTRY, 'tbsp', 28, '16 oz jar', 3.5, 180, { allergens: ['peanut'] }),
  i('honey', 'honey', PANTRY, 'tbsp', 24, '12 oz bottle', 4.5, 365),
  i('soy-sauce', 'soy sauce', PANTRY, 'tbsp', 30, '15 oz bottle', 3.5, 365, { allergens: ['soy', 'gluten'] }),

  i('olive-oil', 'olive oil', SPICE, 'tbsp', 34, '17 oz bottle', 7, 365),
  i('sesame-oil', 'sesame oil', SPICE, 'tbsp', 16, '8 oz bottle', 4, 365, { allergens: ['sesame'] }),
  i('salt', 'salt', SPICE, 'tsp', 150, '26 oz canister', 1.5, 3650, { staple: true }),
  i('pepper', 'black pepper', SPICE, 'tsp', 40, '4 oz jar', 4, 730, { staple: true }),
  i('cumin', 'ground cumin', SPICE, 'tsp', 30, '2 oz jar', 3, 730, { staple: true }),
  i('paprika', 'paprika', SPICE, 'tsp', 30, '2 oz jar', 3, 730, { staple: true }),
  i('oregano', 'dried oregano', SPICE, 'tsp', 30, '1 oz jar', 2.5, 730, { staple: true }),
  i('curry-powder', 'curry powder', SPICE, 'tsp', 24, '2 oz jar', 4, 730),
  i('garam-masala', 'garam masala', SPICE, 'tsp', 18, '1.5 oz jar', 4, 730),

  i('peas', 'frozen peas', FROZEN, 'cup', 3, '12 oz bag', 1.75, 240, { freeze: true }),
];

const r = (
  id: string, name: string, minutes: number, protein: string, cuisine: string, kid: boolean,
  ingredients: Array<[string, number]>, steps: string[],
): MealRecipe => ({ id, name, minutes, protein, cuisine, kid, ingredients, steps });

export const CATALOG_RECIPES: MealRecipe[] = [
  // chicken
  r('sheet-pan-chicken', 'Sheet-pan chicken with potatoes and green beans', 40, 'chicken', 'American', true,
    [['chicken-thigh', 1.5], ['potato', 1.5], ['green-beans', 1], ['olive-oil', 3], ['paprika', 2], ['garlic', 3], ['salt', 1], ['pepper', 1]],
    ['Heat the oven to 425F. Cut the potatoes small, toss with half the oil and salt, roast 15 minutes.', 'Rub the chicken with paprika, garlic, oil, salt and pepper. Add it and the beans to the pan.', 'Roast 20 minutes more, until the chicken reads 165F.']),
  r('chicken-fajitas', 'Chicken fajitas', 25, 'chicken', 'Mexican', true,
    [['chicken-breast', 1.25], ['bell-pepper', 3], ['onion', 1], ['tortilla', 8], ['lime', 1], ['paprika', 2], ['cumin', 1], ['cheddar', 1], ['olive-oil', 2], ['salt', 1]],
    ['Slice the chicken, peppers and onion. Toss the chicken with the spices and salt.', 'Sear the chicken in a hot pan until cooked through and set it aside.', 'Cook the peppers and onion until soft. Add the chicken back with the lime juice.', 'Serve in warm tortillas with the cheese.']),
  r('chicken-stir-fry', 'Peanut chicken stir-fry', 25, 'chicken', 'Asian', true,
    [['chicken-breast', 1.25], ['rice', 1.5], ['bell-pepper', 2], ['broccoli', 0.75], ['peanut-butter', 3], ['soy-sauce', 3], ['honey', 1], ['garlic', 2], ['olive-oil', 2]],
    ['Start the rice. Whisk the peanut butter, soy sauce and honey with a few spoons of hot water.', 'Sear the sliced chicken in the oil until cooked through and set it aside.', 'Stir-fry the vegetables and garlic 4 minutes. Add the chicken and sauce and toss.']),
  r('chicken-curry', 'Coconut chicken curry with rice', 35, 'chicken', 'Indian', true,
    [['chicken-thigh', 1.5], ['rice', 1.5], ['coconut-milk', 1], ['onion', 1], ['garlic', 3], ['ginger', 1], ['curry-powder', 2], ['spinach', 5], ['olive-oil', 2], ['salt', 1]],
    ['Start the rice. Cut the chicken into bites.', 'Soften the onion, garlic and ginger in the oil. Stir in the curry powder for a minute.', 'Add the chicken and coconut milk and simmer 15 minutes, until cooked through.', 'Stir in the spinach until it wilts. Salt to taste and serve over the rice.']),
  r('chicken-noodle-soup', 'Chicken noodle soup', 35, 'chicken', 'American', true,
    [['chicken-breast', 1], ['noodle', 8], ['carrot', 0.5], ['onion', 1], ['chicken-broth', 8], ['garlic', 2], ['olive-oil', 1], ['salt', 1]],
    ['Soften the onion, carrot and garlic in the oil.', 'Add the broth and the whole chicken breasts. Simmer 15 minutes, until cooked through. Lift out and shred.', 'Boil the noodles in the soup until tender and add the chicken back.']),
  r('roast-chicken', 'Roast chicken with carrots and potatoes', 75, 'chicken', 'American', true,
    [['whole-chicken', 1], ['potato', 2], ['carrot', 1], ['lemon', 1], ['garlic', 4], ['olive-oil', 2], ['salt', 2], ['pepper', 1]],
    ['Heat the oven to 425F. Cut the potatoes and carrots into chunks and toss with oil and salt in a roasting pan.', 'Put the lemon and garlic inside the chicken, rub it with oil, salt and pepper, and set it on the vegetables.', 'Roast about an hour, until the thigh reads 165F. Rest 10 minutes before carving.']),
  r('chicken-shawarma-bowls', 'Chicken shawarma bowls', 30, 'chicken', 'Mediterranean', true,
    [['chicken-thigh', 1.5], ['rice', 1.5], ['cucumber', 1], ['tomato', 2], ['yogurt', 0.75], ['lemon', 1], ['cumin', 2], ['paprika', 2], ['garlic', 2], ['olive-oil', 2], ['salt', 1]],
    ['Start the rice. Toss the chicken with the spices, half the garlic, half the lemon, oil and salt.', 'Sear or broil the chicken until cooked through, then slice.', 'Stir the rest of the garlic and lemon into the yogurt. Chop the cucumber and tomato.', 'Build bowls: rice, chicken, vegetables, sauce.']),
  r('honey-garlic-drumsticks', 'Honey-garlic drumsticks with rice and broccoli', 50, 'chicken', 'American', true,
    [['chicken-drumstick', 3], ['rice', 1.5], ['broccoli', 1], ['honey', 3], ['soy-sauce', 3], ['garlic', 3], ['olive-oil', 1]],
    ['Heat the oven to 425F. Toss the drumsticks with the honey, soy sauce and garlic on a lined pan.', 'Bake 40 minutes, turning once, until they read 175F. Start the rice.', 'Roast the broccoli with the oil for the last 15 minutes.']),

  // beef
  r('beef-bolognese', 'Spaghetti bolognese', 40, 'beef', 'Italian', true,
    [['ground-beef', 1], ['spaghetti', 16], ['crushed-tomato', 1], ['onion', 1], ['carrot', 0.25], ['garlic', 2], ['parmesan', 0.5], ['olive-oil', 1], ['salt', 1]],
    ['Soften the onion, carrot and garlic in the oil.', 'Brown the beef, then add the tomatoes and simmer 20 minutes.', 'Boil the spaghetti, toss with the sauce and top with Parmesan.']),
  r('beef-tacos', 'Beef tacos', 20, 'beef', 'Mexican', true,
    [['ground-beef', 1], ['tortilla', 8], ['lettuce', 1], ['tomato', 2], ['cheddar', 1], ['onion', 0.5], ['cumin', 2], ['paprika', 1], ['salt', 1]],
    ['Brown the beef with the onion. Stir in the spices, salt and a splash of water.', 'Chop the lettuce and tomato.', 'Fill warm tortillas with beef, vegetables and cheese.']),
  r('burgers', 'Burgers with oven fries', 35, 'beef', 'American', true,
    [['ground-beef', 1.5], ['bun', 4], ['potato', 2], ['lettuce', 0.5], ['tomato', 1], ['cheddar', 0.5], ['olive-oil', 2], ['salt', 1]],
    ['Heat the oven to 425F. Cut the potatoes into fries, toss with oil and salt, bake 25 minutes.', 'Shape four patties, salt them, and cook 4 minutes a side.', 'Serve on the buns with cheese, lettuce and tomato.']),
  r('beef-stew', 'Beef and vegetable stew', 90, 'beef', 'American', true,
    [['beef-stew', 1.5], ['potato', 1.5], ['carrot', 0.75], ['onion', 1], ['chicken-broth', 4], ['crushed-tomato', 1], ['flour', 0.25], ['olive-oil', 2], ['salt', 1]],
    ['Toss the beef in the flour and salt and brown it in the oil in batches.', 'Soften the onion, then add the broth and tomatoes and scrape the pot.', 'Add the beef back, cover, and simmer an hour. Add the potatoes and carrots for the last 30 minutes.']),

  // turkey
  r('turkey-tacos', 'Turkey tacos', 20, 'turkey', 'Mexican', true,
    [['ground-turkey', 1.25], ['tortilla', 8], ['lettuce', 1], ['tomato', 2], ['cheddar', 1], ['cumin', 2], ['paprika', 1], ['salt', 1]],
    ['Brown the turkey. Stir in the spices, salt and a splash of water.', 'Chop the lettuce and tomato.', 'Fill warm tortillas with turkey, vegetables and cheese.']),
  r('turkey-meatballs', 'Turkey meatballs with penne', 40, 'turkey', 'Italian', true,
    [['ground-turkey', 1.25], ['penne', 16], ['marinara', 1], ['breadcrumb', 0.5], ['egg', 1], ['parmesan', 0.5], ['garlic', 2], ['salt', 1]],
    ['Heat the oven to 400F. Mix the turkey, crumbs, egg, half the Parmesan, garlic and salt. Roll into balls.', 'Bake 18 minutes, then simmer in the sauce 5 minutes.', 'Boil the penne and serve with the meatballs and the rest of the Parmesan.']),
  r('turkey-chili', 'Turkey and black bean chili', 40, 'turkey', 'American', true,
    [['ground-turkey', 1], ['black-bean', 2], ['crushed-tomato', 1], ['onion', 1], ['bell-pepper', 1], ['cumin', 2], ['paprika', 2], ['cheddar', 0.5], ['olive-oil', 1], ['salt', 1]],
    ['Soften the onion and pepper in the oil. Brown the turkey.', 'Stir in the spices, then the tomatoes and drained beans.', 'Simmer 20 minutes and top with cheese.']),
  r('turkey-rice-bowls', 'Turkey teriyaki rice bowls', 25, 'turkey', 'Asian', true,
    [['ground-turkey', 1], ['rice', 1.5], ['broccoli', 1], ['soy-sauce', 3], ['honey', 2], ['garlic', 2], ['ginger', 1], ['scallion', 1], ['sesame-oil', 1]],
    ['Start the rice. Steam the broccoli.', 'Brown the turkey with the garlic and ginger.', 'Stir in the soy sauce, honey and sesame oil and cook until glossy. Serve over rice with broccoli and scallions.']),

  // pork
  r('pork-chops', 'Pork chops with mashed potatoes and green beans', 35, 'pork', 'American', true,
    [['pork-chop', 1.5], ['potato', 2], ['green-beans', 1], ['butter', 3], ['milk', 0.5], ['garlic', 2], ['olive-oil', 1], ['salt', 1]],
    ['Boil the potatoes until tender, then mash with the butter, milk and salt.', 'Salt the chops and sear 4 to 5 minutes a side, until they read 145F. Rest 5 minutes.', 'Cook the green beans with the garlic in the same pan.']),
  r('sausage-penne', 'Sausage and spinach penne', 30, 'pork', 'Italian', true,
    [['sausage', 1], ['penne', 16], ['spinach', 5], ['crushed-tomato', 1], ['garlic', 2], ['parmesan', 0.5], ['olive-oil', 1]],
    ['Boil the penne.', 'Brown the sausage, broken up, with the garlic. Add the tomatoes and simmer 10 minutes.', 'Stir in the spinach and the pasta. Top with Parmesan.']),
  r('pork-fried-rice', 'Pork fried rice', 25, 'pork', 'Asian', true,
    [['ground-pork', 1], ['rice', 1.5], ['egg', 2], ['peas', 1], ['carrot', 0.25], ['soy-sauce', 3], ['sesame-oil', 1], ['scallion', 1], ['garlic', 2], ['olive-oil', 1]],
    ['Cook the rice and spread it out to cool, or use leftover rice.', 'Brown the pork and set it aside. Scramble the eggs and set them aside.', 'Fry the garlic, carrot and peas, add the rice, then the soy sauce and sesame oil. Fold everything back in with the scallions.']),

  // fish
  r('fish-tacos', 'Fish tacos with lime slaw', 25, 'fish', 'Mexican', true,
    [['white-fish', 1.25], ['tortilla', 8], ['cabbage', 7], ['lime', 2], ['yogurt', 0.5], ['cumin', 1], ['paprika', 1], ['olive-oil', 2], ['salt', 1]],
    ['Toss the cabbage with half the lime juice and a pinch of salt.', 'Rub the fish with the spices and salt. Sear in the oil 3 minutes a side, until it flakes.', 'Stir the rest of the lime into the yogurt.', 'Fill warm tortillas with fish, slaw and sauce.']),
  r('salmon-rice-broccoli', 'Honey-soy salmon with rice and broccoli', 25, 'fish', 'Asian', true,
    [['salmon', 1.5], ['rice', 1.5], ['broccoli', 1], ['soy-sauce', 3], ['honey', 2], ['garlic', 2], ['olive-oil', 1]],
    ['Start the rice. Heat the oven to 400F.', 'Mix the soy sauce, honey and garlic. Set the salmon and broccoli on a sheet pan, spoon the sauce on the salmon, oil the broccoli.', 'Bake 12 to 15 minutes, until the salmon flakes. Serve over the rice.']),
  r('lemon-fish-potatoes', 'Lemon butter fish with potatoes', 30, 'fish', 'American', true,
    [['white-fish', 1.25], ['potato', 1.5], ['green-beans', 0.75], ['butter', 3], ['lemon', 1], ['garlic', 2], ['olive-oil', 2], ['salt', 1]],
    ['Heat the oven to 425F. Cut the potatoes small, toss with oil and salt, roast 15 minutes.', 'Add the green beans and the fish to the pan.', 'Melt the butter with the garlic and lemon and pour it over the fish. Roast 10 to 12 minutes more.']),
  r('salmon-sweet-potato', 'Baked salmon with sweet potatoes and spinach', 35, 'fish', 'American', true,
    [['salmon', 1.5], ['sweet-potato', 1.5], ['spinach', 5], ['lemon', 1], ['olive-oil', 2], ['salt', 1]],
    ['Heat the oven to 425F. Cube the sweet potatoes, toss with oil and salt, roast 20 minutes.', 'Add the salmon to the pan and roast 12 minutes more.', 'Wilt the spinach in a pan with a little oil and lemon.']),

  // shrimp
  r('shrimp-pasta', 'Garlic shrimp pasta', 20, 'shrimp', 'Italian', true,
    [['shrimp', 1], ['spaghetti', 12], ['spinach', 5], ['garlic', 4], ['butter', 3], ['lemon', 1], ['parmesan', 0.5]],
    ['Boil the pasta and save a cup of the water.', 'Melt the butter and cook the garlic 1 minute. Add the shrimp and cook 2 minutes a side.', 'Add the pasta, spinach, lemon and a splash of pasta water. Toss until the spinach wilts and top with Parmesan.']),
  r('shrimp-fried-rice', 'Shrimp fried rice', 20, 'shrimp', 'Asian', true,
    [['shrimp', 1], ['rice', 1.5], ['egg', 3], ['peas', 1], ['carrot', 0.25], ['soy-sauce', 3], ['sesame-oil', 1], ['scallion', 1], ['garlic', 2], ['olive-oil', 2]],
    ['Cook the rice and spread it out to cool, or use leftover rice.', 'Scramble the eggs and set them aside. Cook the shrimp 2 minutes a side and set aside.', 'Fry the garlic, carrot and peas, add the rice, then the soy sauce and sesame oil. Fold everything back in with the scallions.']),

  // meatless
  r('dal-rice', 'Red lentil dal with rice', 30, 'veg', 'Indian', true,
    [['lentil', 1.5], ['rice', 1.5], ['onion', 1], ['tomato', 2], ['garlic', 3], ['ginger', 1], ['curry-powder', 1], ['cumin', 1], ['spinach', 5], ['olive-oil', 2], ['salt', 1]],
    ['Start the rice. Rinse the lentils.', 'Soften the onion, garlic and ginger in the oil. Stir in the spices and tomatoes.', 'Add the lentils and 4 cups of water. Simmer 20 minutes, until soft. Stir in the spinach and salt.']),
  r('chana-masala', 'Chickpea curry with rice', 30, 'veg', 'Indian', true,
    [['chickpea', 2], ['rice', 1.5], ['crushed-tomato', 1], ['onion', 1], ['garlic', 3], ['ginger', 1], ['garam-masala', 2], ['cilantro', 1], ['olive-oil', 2], ['salt', 1]],
    ['Start the rice. Soften the onion, garlic and ginger in the oil.', 'Stir in the garam masala, then the tomatoes and drained chickpeas.', 'Simmer 15 minutes. Salt to taste and top with cilantro.']),
  r('veg-penne', 'Vegetable penne with tomato sauce', 30, 'veg', 'Italian', true,
    [['penne', 16], ['zucchini', 2], ['bell-pepper', 1], ['mushroom', 8], ['marinara', 1], ['parmesan', 0.5], ['garlic', 2], ['olive-oil', 2]],
    ['Boil the penne.', 'Cook the sliced vegetables and garlic in the oil until browned.', 'Add the sauce, then the pasta. Top with Parmesan.']),
  r('bean-quesadillas', 'Black bean quesadillas', 20, 'veg', 'Mexican', true,
    [['black-bean', 2], ['tortilla', 8], ['cheddar', 2], ['bell-pepper', 1], ['onion', 0.5], ['cumin', 1], ['avocado', 2]],
    ['Cook the pepper and onion until soft. Mash in the beans and cumin.', 'Fill the tortillas with beans and cheese, fold, and crisp 2 minutes a side.', 'Serve with sliced avocado.']),
  r('mac-and-cheese', 'Baked mac and cheese with broccoli', 40, 'veg', 'American', true,
    [['penne', 16], ['cheddar', 2], ['milk', 2], ['butter', 4], ['flour', 0.25], ['broccoli', 1], ['salt', 1]],
    ['Heat the oven to 375F. Boil the pasta, adding the broccoli for the last 3 minutes.', 'Melt the butter, whisk in the flour, then the milk. Simmer until thick and stir in most of the cheese.', 'Mix with the pasta, top with the rest of the cheese, and bake 15 minutes.']),
  r('shakshuka', 'Eggs in tomato sauce with crusty bread', 30, 'veg', 'Mediterranean', true,
    [['egg', 8], ['crushed-tomato', 1], ['onion', 1], ['bell-pepper', 1], ['garlic', 2], ['cumin', 1], ['paprika', 2], ['feta', 0.5], ['bread', 1], ['olive-oil', 2]],
    ['Soften the onion and pepper in the oil. Add the garlic, spices and tomatoes and simmer 10 minutes.', 'Make wells and crack in the eggs. Cover and cook until just set.', 'Top with feta and serve with the bread.']),
  r('minestrone', 'Minestrone soup with bread', 40, 'veg', 'Italian', true,
    [['chickpea', 1], ['carrot', 0.5], ['zucchini', 1], ['onion', 1], ['crushed-tomato', 1], ['veg-broth', 6], ['penne', 4], ['parmesan', 0.25], ['garlic', 2], ['olive-oil', 2], ['bread', 1]],
    ['Soften the onion, carrot and garlic in the oil.', 'Add the broth, tomatoes, chickpeas and zucchini. Simmer 15 minutes.', 'Add the pasta and cook until tender. Top with Parmesan and serve with the bread.']),
  r('sweet-potato-bowls', 'Sweet potato and black bean bowls', 35, 'veg', 'Mexican', true,
    [['sweet-potato', 2], ['black-bean', 2], ['rice', 1.5], ['avocado', 1], ['lime', 1], ['cumin', 2], ['paprika', 1], ['olive-oil', 2], ['salt', 1]],
    ['Heat the oven to 425F. Cube the sweet potatoes, toss with oil, spices and salt, roast 25 minutes.', 'Start the rice. Warm the beans with a pinch of cumin.', 'Build bowls with rice, beans, sweet potatoes, avocado and lime.']),
];

// Prep day: what each ingredient needs ahead, and dinners that can be set up early.
const PREP: Record<string, string> = {
  onion: 'dice', 'bell-pepper': 'slice', carrot: 'chop', broccoli: 'cut up', 'green-beans': 'trim',
  'sweet-potato': 'cube', garlic: 'peel and mince', ginger: 'grate', zucchini: 'slice', scallion: 'slice',
  cilantro: 'wash and chop', mushroom: 'slice',
};
const AHEAD: Record<string, string> = {
  'chicken-curry': 'Cut the chicken and toss it with the curry powder, refrigerate.',
  'chicken-shawarma-bowls': 'Toss the chicken with the spices and lemon, refrigerate.',
  'turkey-chili': 'Cook the whole pot and refrigerate. It reheats well.',
  'turkey-meatballs': 'Roll the meatballs and refrigerate them raw on a covered tray.',
  'beef-bolognese': 'Cook the whole sauce and refrigerate. Boil the pasta on the night.',
  'beef-stew': 'Cook the whole pot and refrigerate. It reheats well.',
  'dal-rice': 'Cook the dal and refrigerate. Rewarm with a splash of water.',
  'chana-masala': 'Cook the whole pot and refrigerate.',
  'minestrone': 'Cook the soup without the pasta and refrigerate. Add the pasta on the night.',
  'chicken-noodle-soup': 'Make the soup and shred the chicken. Boil the noodles on the night.',
};
const RAW_AHEAD = new Set(['chicken-curry', 'chicken-shawarma-bowls', 'turkey-meatballs']);
// A typical warehouse-club pack, used only when the owner sets a bulk store. Only what keeps past a month.
const BULK: Record<string, { pack: number; packLabel: string; price: number }> = {
  rice: { pack: 55, packLabel: '25 lb bag', price: 20 },
  'olive-oil': { pack: 135, packLabel: '2 L bottle', price: 20 },
  salmon: { pack: 3, packLabel: '3 lb frozen bag', price: 27 },
  shrimp: { pack: 2, packLabel: '2 lb frozen bag', price: 18 },
  'chicken-thigh': { pack: 6, packLabel: '6 lb pack', price: 24 },
  'crushed-tomato': { pack: 8, packLabel: '8-can pack', price: 12 },
  'black-bean': { pack: 8, packLabel: '8-can pack', price: 8 },
  chickpea: { pack: 8, packLabel: '8-can pack', price: 8 },
  marinara: { pack: 3, packLabel: '3-jar pack', price: 10 },
  'chicken-broth': { pack: 24, packLabel: '6-carton pack', price: 11 },
};
for (const item of CATALOG_INGREDIENTS) {
  if (PREP[item.id]) item.prep = PREP[item.id];
  if (BULK[item.id]) item.bulk = BULK[item.id];
}
for (const recipe of CATALOG_RECIPES) {
  if (AHEAD[recipe.id]) recipe.ahead = AHEAD[recipe.id];
  if (RAW_AHEAD.has(recipe.id)) recipe.aheadRaw = true;
}
