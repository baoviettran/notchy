use notchy_lib::database::{domains::schedules::{create_schedule,post_due_schedule},migrations::{bootstrap_current,FailurePoint},types::{NewSchedule,ScheduleKind,ScheduleFrequency,OperationId,IsoDate}};
use rusqlite::Connection;
fn setup(kind:ScheduleKind) -> (Connection,String) {
 let root=std::env::temp_dir().join(format!("notchy-post-{}",OperationId::generate().as_str()));
 std::fs::create_dir_all(&root).unwrap();
 let path=root.join("notchy.sqlite");
 bootstrap_current(&path,FailurePoint::None).unwrap();
 let mut db=Connection::open(path).unwrap();
 db.execute_batch("PRAGMA foreign_keys=ON; INSERT INTO accounts(id,name,type,currency,archived,created_at,updated_at) VALUES ('a','A','cash','VND',0,'x','x'),('b','B','cash','VND',0,'x','x');").unwrap();
 let id=create_schedule(&mut db,OperationId::generate(),NewSchedule {name:"Rent".into(),kind,amount:50000,account_id:"a".into(),transfer_account_id:if kind==ScheduleKind::Transfer {Some("b".into())} else {None},tag_id:None,payee:None,description:None,frequency:ScheduleFrequency::Monthly,start_date:"2026-01-01".into(),end_date:None,posts_transaction:1}).unwrap();
 (db,id)
}
#[test]
fn failed_advancement_rolls_back_financial_rows_then_resume_posts_once() {
 for kind in [ScheduleKind::Expense,ScheduleKind::Income,ScheduleKind::Transfer] {
 let (mut db,id)=setup(kind);
 db.execute_batch("CREATE TRIGGER fail_advance BEFORE UPDATE OF next_due_date ON schedules BEGIN SELECT RAISE(ABORT,'fail advance'); END;").unwrap();
 assert!(post_due_schedule(&mut db,OperationId::generate(),&id,IsoDate::parse("2026-02-01").unwrap()).is_err());
 assert_eq!(db.query_row("SELECT COUNT(*) FROM transactions",[],|r|r.get::<_,i64>(0)).unwrap(),0);
 db.execute_batch("DROP TRIGGER fail_advance").unwrap();
 let op=OperationId::generate();
 assert_eq!(post_due_schedule(&mut db,op.clone(),&id,IsoDate::parse("2026-02-01").unwrap()).unwrap().posted,2);
 assert_eq!(post_due_schedule(&mut db,op,&id,IsoDate::parse("2026-02-01").unwrap()).unwrap().posted,2);
 assert_eq!(post_due_schedule(&mut db,OperationId::generate(),&id,IsoDate::parse("2026-02-01").unwrap()).unwrap().posted,0);
 assert_eq!(db.query_row("SELECT COUNT(*) FROM transactions",[],|r|r.get::<_,i64>(0)).unwrap(),2);
 }
}
#[test]
fn later_occurrence_failure_rolls_back_whole_pass() {
 let(mut db,id)=setup(ScheduleKind::Expense);
 db.execute_batch("CREATE TRIGGER fail_second BEFORE INSERT ON transactions WHEN NEW.date='2026-02-01' BEGIN SELECT RAISE(ABORT,'second'); END;").unwrap();
 assert!(post_due_schedule(&mut db,OperationId::generate(),&id,IsoDate::parse("2026-02-01").unwrap()).is_err());
 assert_eq!(db.query_row("SELECT COUNT(*) FROM transactions",[],|r|r.get::<_,i64>(0)).unwrap(),0);
}
#[test]
fn recurrence_matches_shared_browser_corpus() {
 let cases:serde_json::Value=serde_json::from_str(include_str!("fixtures/recurrence-cases.json")).unwrap();
 for case in cases.as_array().unwrap() {
 let date=IsoDate::parse(case["date"].as_str().unwrap()).unwrap();
 let frequency:ScheduleFrequency=serde_json::from_value(case["frequency"].clone()).unwrap();
 assert_eq!(notchy_lib::database::domains::civil_date::next_due_date(&date,&frequency).unwrap().as_str(),case["next"].as_str().unwrap());
 }
 assert!(notchy_lib::database::domains::civil_date::next_due_date(&IsoDate::parse("9999-12-31").unwrap(),&ScheduleFrequency::Monthly).is_err());
}
#[test]
fn capped_pass_resumes_from_committed_next_date_without_duplicates() {
 let(mut db,id)=setup(ScheduleKind::Expense);
 db.execute("UPDATE schedules SET start_date='2020-01-01',next_due_date='2020-01-01' WHERE id=?1",[&id]).unwrap();
 let today=IsoDate::parse("2026-01-01").unwrap();
 let first=post_due_schedule(&mut db,OperationId::generate(),&id,today.clone()).unwrap();
 assert_eq!(first.posted,24);assert!(first.capped);
 db.execute("UPDATE schedules SET errored_at=NULL WHERE id=?1",[&id]).unwrap();
 let second=post_due_schedule(&mut db,OperationId::generate(),&id,today).unwrap();
 assert_eq!(second.posted,24);assert!(second.capped);
 let (rows,dates)=db.query_row("SELECT COUNT(*),COUNT(DISTINCT date) FROM transactions",[],|r|Ok((r.get::<_,i64>(0)?,r.get::<_,i64>(1)?))).unwrap();
 assert_eq!((rows,dates),(48,48));
}
#[test]
fn reminder_pass_advances_without_financial_effect_and_deleted_account_is_rejected() {
 let(mut db,id)=setup(ScheduleKind::Expense);
 db.execute("UPDATE schedules SET posts_transaction=0 WHERE id=?1",[&id]).unwrap();
 let result=post_due_schedule(&mut db,OperationId::generate(),&id,IsoDate::parse("2026-02-01").unwrap()).unwrap();
 assert_eq!(result.posted,0);assert!(result.reminder_due);assert!(result.advanced);
 db.execute("UPDATE accounts SET deleted_at='x' WHERE id='a'",[]).unwrap();
 assert!(post_due_schedule(&mut db,OperationId::generate(),&id,IsoDate::parse("2026-03-01").unwrap()).is_err());
 assert_eq!(db.query_row("SELECT COUNT(*) FROM transactions",[],|r|r.get::<_,i64>(0)).unwrap(),0);
}
#[test]
fn enrolling_an_income_schedule_stops_future_auto_posting_and_keeps_history() {
 use notchy_lib::database::domains::forecast::{load_forecast_state,mutate_forecast,ForecastMutation};
 use notchy_lib::database::domains::schedules::update_schedule;
 use notchy_lib::database::types::ScheduleUpdate;
 let(mut db,id)=setup(ScheduleKind::Income);
 assert_eq!(post_due_schedule(&mut db,OperationId::generate(),&id,IsoDate::parse("2026-02-01").unwrap()).unwrap().posted,2);
 let history:Vec<(String,String,i64)>={let mut s=db.prepare("SELECT id,date,amount FROM transactions ORDER BY id").unwrap();s.query_map([],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?))).unwrap().map(Result::unwrap).collect()};
 let enroll=|db:&Connection,schedule:&str|->ForecastMutation{serde_json::from_value(serde_json::json!({"expectedRevision":load_forecast_state(db,&IsoDate::parse("2026-02-02").unwrap()).unwrap().content_revision,"kind":"enroll-schedule","payload":{"scheduleId":schedule,"fundsSpending":true}})).unwrap()};
 let today=IsoDate::parse("2026-02-02").unwrap();
 let input=enroll(&db,&id);
 let source_id=mutate_forecast(&mut db,OperationId::generate(),&today,input).unwrap().entity_id.unwrap();
 let state=load_forecast_state(&db,&IsoDate::parse("2026-02-02").unwrap()).unwrap();
 let source=state.sources.iter().find(|s|s.id==source_id).unwrap();
 assert_eq!((source.schedule_id.as_deref(),source.anchor_date.as_str(),source.amount,source.account_id.as_str()),(Some(id.as_str()),"2026-03-01",50000,"a"));
 assert_eq!(state.occurrences.iter().map(|o|o.expected_date.as_str()).collect::<Vec<_>>(),vec!["2026-03-01"]);
 assert_eq!(db.query_row("SELECT posts_transaction FROM schedules WHERE id=?1",[&id],|r|r.get::<_,i64>(0)).unwrap(),0);
 let later=post_due_schedule(&mut db,OperationId::generate(),&id,IsoDate::parse("2026-04-01").unwrap()).unwrap();
 assert_eq!((later.posted,later.reminder_due),(0,true));
 update_schedule(&mut db,OperationId::generate(),&id,ScheduleUpdate{name:"Salary".into(),kind:ScheduleKind::Income,amount:50000,account_id:"a".into(),transfer_account_id:None,tag_id:None,payee:None,description:None,frequency:ScheduleFrequency::Monthly,start_date:"2026-01-01".into(),end_date:None,posts_transaction:1,enabled:1,next_due_date:None}).unwrap();
 assert_eq!(db.query_row("SELECT posts_transaction FROM schedules WHERE id=?1",[&id],|r|r.get::<_,i64>(0)).unwrap(),0);
 let after:Vec<(String,String,i64)>={let mut s=db.prepare("SELECT id,date,amount FROM transactions ORDER BY id").unwrap();s.query_map([],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?))).unwrap().map(Result::unwrap).collect()};
 assert_eq!(after,history);
 let again=enroll(&db,&id);
 assert!(mutate_forecast(&mut db,OperationId::generate(),&today,again).is_err());
 let(mut expense_db,expense_id)=setup(ScheduleKind::Expense);
 let input=enroll(&expense_db,&expense_id);
 assert!(mutate_forecast(&mut expense_db,OperationId::generate(),&today,input).is_err());
}
