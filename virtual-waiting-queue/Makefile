.PHONY: setup up down ping cli step1 typecheck

setup: up
	npm install

up:
	docker compose up -d --wait

down:
	docker compose down

ping:
	docker compose exec redis redis-cli ping

cli:
	docker compose exec redis redis-cli

step1: up
	npm run step1

step2: up
	npm run step2

step3: up
	npm run step3

step4: up
	npm run step4

step5: up
	npm run step5

step6: up
	npm run step6

step6-ungated: up
	npm run step6 -- --no-gate

typecheck:
	npm run typecheck